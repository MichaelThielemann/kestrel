import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { amountOf, AREAS_NOTICE_HINT, areaError, describeAreas, resolveEnvironment } from "./areas.ts";
import { createBackup, listBackups, prune, unpin, verifiedText, verifyBackup } from "./backup.ts";
import { projectFacts } from "./bundle.ts";
import { failureOf, type OpsContext, type UncheckedRebuild } from "./context.ts";
import { resolveCredential, type CommandRunner } from "./credentials.ts";
import {
  ENVIRONMENTS_FILE,
  environmentProblems,
  loadEnvironments,
  updateSettings,
  type Environment,
  type StorageConfig,
} from "./environments.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "./errors.ts";
import { Journal } from "./journal.ts";
import { Interrupt, interruptible, type SignalSource } from "./interrupt.ts";
import { hex, parseBackupId, parseJson, type BackupKind } from "./layout.ts";
import { acquireLock, breakLocks, type Lock } from "./lock.ts";
import { createOutput, printableLines, reportFailure, type Output } from "./output.ts";
import { packageDir, packageEntry } from "./packages.ts";
import type { Prompt } from "./questions.ts";
import { fixedText, literal, Redactor } from "./redact.ts";
import type { PollOptions } from "./replica.ts";
import type { PointTarget } from "./point.ts";
import { restoreBackup, restoreToLocal } from "./restore.ts";
import { restoreAt } from "./restoreAt.ts";
import { s3Store } from "./s3Store.ts";
import { status } from "./status.ts";
import { warnMovedAreas } from "./stored.ts";
import type { ObjectStore } from "./store.ts";
import { localTarget, type TargetFactory } from "./target.ts";
import type { UpdateCommands } from "./update/command.ts";
import type { ContentReview, DatabaseCheck, HostFacts, UpdateSteps } from "./update/types.ts";
import { createWorkspace, stateDir, type Workspace } from "./workspace.ts";

export { runUpdate, UPDATE_USAGE } from "./update/command.ts";

/** Builds an object store from a storage block with resolved credentials; tests replace it. */
export type StoreFactory = (
  config: StorageConfig,
  credentials: { accessKeyId: string; secretAccessKey: string } | null,
  role: "tool" | "app",
) => ObjectStore;

/** What {@link runOps} needs from its host; everything but the streams has a default. */
export interface RunOptions {
  /** The project root holding `kestrel.environments.json`. Default: the working directory. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Interactive prompt; without one every question needs `--yes` or `--answers`. */
  prompt?: Prompt;
  /** Target adapters by name, besides the built-in `local`. */
  targets?: Record<string, TargetFactory>;
  stores?: StoreFactory;
  clock?: () => number;
  /** Root of the local working directories. Default: the per-user state directory. */
  stateRoot?: string;
  poll?: PollOptions;
  /** How long a start waits for the app's readiness check, in place of `update.readyTimeoutSeconds` of the environment. */
  readyTimeoutMs?: number;
  runCommand?: CommandRunner;
  /** Package versions and lockfile hash to record instead of reading them from the project, as a bundle does. */
  project?: { versions: Record<string, string>; lockfileSha256: string | null };
  /** Where SIGINT and SIGTERM arrive while a writing command runs. Default: `process`. */
  signals?: SignalSource;
  /** The directory `update.release.dir` is relative to; a bundle passes the directory that holds it. Default: {@link RunOptions.cwd}. */
  releaseRoot?: string;
  /** Facts the host project contributes to an update, as `bundle.json` carries them. Default: none. */
  host?: HostFacts;
  /** What `update prepare` warns about on the migrated copy of the stored content, see {@link ContentReview}. Default: nothing. */
  reviewContent?: ContentReview;
  /** Replaces the check of a copy of the database, which by default starts the release through `update.localBoot`; for tests. */
  checkDatabase?: DatabaseCheck;
  /** Steps of an update that replace the real ones; for tests of one phase. */
  updateSteps?: Partial<UpdateSteps>;
  /** Update commands that replace the real ones; for tests of the command line. */
  updateCommands?: Partial<UpdateCommands>;
}

/** The usage text of the commands {@link runOps} understands. */
export const USAGE = `usage:
  status                          [--env <name>]
  backup create [--freeze] [--kind manual|scheduled|cutover]
  backup list
  backup verify <id>
  backup prune [--dry-run]
  restore --backup <id> [--no-safety-backup]
  restore (--at <time> | --generation <name>) [--no-safety-backup]
  restore --to local <dir> (--backup <id> [--with-media] | --latest | --at <time> | --generation <name>) [--keep-sessions | --scrub-accounts]
  <time>: ISO 8601 with its offset, such as 2026-11-27T14:59:00Z, or epoch milliseconds
common options: --env <name>, --json, --yes, --answers <file>, --keep (keep the local working directory),
  --break-lock (release the lock of a run that ended without releasing it)
exit codes: 0 done, 1 a check failed or a step was refused, 2 usage or configuration error`;

/** A command line split into operands and flags. */
export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

type Parsed = ParsedArgs;

const VALUE_FLAGS = new Set(["--env", "--kind", "--backup", "--to", "--answers", "--at", "--generation"]);

/** Splits `argv` into operands and flags; a flag in `valueFlags` takes the next argument as its value (exit 2 without one). */
export function parseArgs(argv: readonly string[], valueFlags: ReadonlySet<string>): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) positional.push(arg);
    else if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new OpsError(`${arg} needs a value`, 2, arg);
      flags.set(arg, value);
      i += 1;
    } else flags.set(arg, true);
  }
  return { positional, flags };
}

const parse = (argv: readonly string[]): Parsed => parseArgs(argv, VALUE_FLAGS);

const KNOWN_FLAGS = new Set([
  ...VALUE_FLAGS,
  "--freeze",
  "--dry-run",
  "--no-safety-backup",
  "--latest",
  "--with-media",
  "--keep-sessions",
  "--scrub-accounts",
  "--json",
  "--yes",
  "--keep",
  "--break-lock",
]);

type Command =
  | { name: "status" }
  | { name: "backup-create"; kind: BackupKind; freeze: boolean }
  | { name: "backup-list" }
  | { name: "backup-verify"; id: string }
  | { name: "backup-prune"; dryRun: boolean }
  | { name: "restore"; backupId: string; noSafetyBackup: boolean }
  | { name: "restore-at"; point: PointTarget; noSafetyBackup: boolean }
  | {
      name: "restore-local";
      dir: string;
      backupId: string | null;
      point: PointTarget | null;
      withMedia: boolean;
      keepSessions: boolean;
      scrubAccounts: boolean;
    };

const COMMON_FLAGS = ["--env", "--json", "--yes", "--answers", "--keep", "--break-lock"];

const COMMANDS: Record<Command["name"], { label: string; flags: string[] }> = {
  status: { label: "status", flags: [] },
  "backup-create": { label: "backup create", flags: ["--freeze", "--kind"] },
  "backup-list": { label: "backup list", flags: [] },
  "backup-verify": { label: "backup verify", flags: [] },
  "backup-prune": { label: "backup prune", flags: ["--dry-run"] },
  restore: { label: "restore --backup", flags: ["--backup", "--no-safety-backup"] },
  "restore-at": {
    label: "restore --at/--generation",
    flags: ["--at", "--generation", "--backup", "--no-safety-backup"],
  },
  "restore-local": {
    label: "restore --to local",
    flags: [
      "--to",
      "--backup",
      "--latest",
      "--at",
      "--generation",
      "--with-media",
      "--keep-sessions",
      "--scrub-accounts",
    ],
  },
};

const usage = (message: string, element?: string): OpsError => new OpsError(message, 2, element);

function backupIdArgument(id: string, element: string): string {
  if (parseBackupId(id) === null)
    throw usage(`${id} is not a backup id (<env>-<yyyymmddThhmmssZ>-<kind>-<4 hex>)`, element);
  return id;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const GENERATION_NAME = /^\d{8}T\d{6}Z(?:-[0-9a-f]+)?$/;

function timeArgument(value: string): number {
  const ms = /^\d+$/.test(value) ? Number(value) : ISO_TIME.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isSafeInteger(ms))
    throw usage(
      `--at takes an ISO 8601 time with its offset, such as 2026-11-27T14:59:00Z, or epoch milliseconds, not ${value}`,
      "--at",
    );
  return ms;
}

function pointArgument(parsed: Parsed): PointTarget | null {
  const at = flagValue(parsed, "--at");
  const generation = flagValue(parsed, "--generation");
  if (at !== null && generation !== null)
    throw usage("restore takes --at <time> or --generation <name>, not both", "--generation");
  if (generation !== null && !GENERATION_NAME.test(generation))
    throw usage(
      `${generation} is not a generation name (<yyyymmddThhmmssZ>, optionally followed by - and hex digits)`,
      "--generation",
    );
  return at !== null ? { at: timeArgument(at) } : generation !== null ? { generation } : null;
}

function commandName(parsed: Parsed): Command["name"] {
  const [command, sub] = parsed.positional;
  if (command === "status") return "status";
  if (command === "backup" && (sub === "create" || sub === "list" || sub === "verify" || sub === "prune"))
    return `backup-${sub}`;
  if (command === "restore")
    return parsed.flags.has("--to")
      ? "restore-local"
      : parsed.flags.has("--at") || parsed.flags.has("--generation")
        ? "restore-at"
        : "restore";
  throw usage(
    command === undefined ? "no command given" : `unknown command ${parsed.positional.slice(0, 2).join(" ")}`,
  );
}

function readCommand(parsed: Parsed): Command {
  const unknown = [...parsed.flags.keys()].filter((f) => !KNOWN_FLAGS.has(f));
  if (unknown.length > 0) throw usage(`unknown option ${unknown.join(", ")}`, unknown[0]);
  const name = commandName(parsed);
  const { label, flags } = COMMANDS[name];
  const allowed = new Set([...COMMON_FLAGS, ...flags]);
  const foreign = [...parsed.flags.keys()].filter((f) => !allowed.has(f));
  if (foreign.length > 0) throw usage(`${label} does not take ${foreign.join(", ")}`, foreign[0]);
  const [, sub, ...rest] = parsed.positional;
  const operands = name === "status" || name === "restore" || name === "restore-at" ? parsed.positional.slice(1) : rest;
  const expected = name === "backup-verify" ? 1 : 0;
  if (name !== "restore-local" && operands.length !== expected)
    throw usage(
      expected === 1 ? "backup verify needs one backup id" : `${label} takes no argument ${operands.join(" ")}`,
    );
  const backup = flagValue(parsed, "--backup");
  switch (name) {
    case "backup-create": {
      const kind = flagValue(parsed, "--kind") ?? "manual";
      if (kind !== "manual" && kind !== "scheduled" && kind !== "cutover")
        throw usage("--kind must be manual, scheduled or cutover", "--kind");
      return { name, kind, freeze: parsed.flags.has("--freeze") };
    }
    case "backup-verify":
      return { name, id: backupIdArgument(operands[0] ?? "", "backup verify") };
    case "backup-prune":
      return { name, dryRun: parsed.flags.has("--dry-run") };
    case "restore":
      if (backup === null)
        throw usage("restore needs --backup <id>, --at <time>, --generation <name> or --to local <dir>", "--backup");
      return {
        name,
        backupId: backupIdArgument(backup, "--backup"),
        noSafetyBackup: parsed.flags.has("--no-safety-backup"),
      };
    case "restore-at": {
      if (backup !== null)
        throw usage("restore takes one of --backup <id>, --at <time> and --generation <name>", "--backup");
      const point = pointArgument(parsed);
      if (point === null) throw usage("restore needs --at <time> or --generation <name>", "--at");
      return { name, point, noSafetyBackup: parsed.flags.has("--no-safety-backup") };
    }
    case "restore-local": {
      if (flagValue(parsed, "--to") !== "local") throw usage("--to takes local <dir>", "--to");
      if (sub === undefined || rest.length > 0) throw usage("restore --to local needs one directory", "--to");
      const latest = parsed.flags.has("--latest");
      const point = pointArgument(parsed);
      if ([backup !== null, latest, point !== null].filter(Boolean).length !== 1)
        throw usage(
          "restore --to local needs one of --backup <id>, --latest, --at <time> and --generation <name>",
          "--backup",
        );
      const withMedia = parsed.flags.has("--with-media");
      if (backup === null && withMedia) throw usage("--with-media needs --backup <id>", "--with-media");
      const keepSessions = parsed.flags.has("--keep-sessions");
      const scrubAccounts = parsed.flags.has("--scrub-accounts");
      if (keepSessions && scrubAccounts)
        throw usage(
          "--scrub-accounts removes the accounts, so --keep-sessions would leave sessions of accounts the copy no longer has",
          "--scrub-accounts",
        );
      return {
        name,
        dir: sub,
        backupId: backup === null ? null : backupIdArgument(backup, "--backup"),
        point,
        withMedia,
        keepSessions,
        scrubAccounts,
      };
    }
    default:
      return { name };
  }
}

/** The value of `flag`, or null when it was not given. */
export function flagValue(parsed: ParsedArgs, flag: string): string | null {
  const v = parsed.flags.get(flag);
  return typeof v === "string" ? v : null;
}

/** The version of this kestrel-ops. */
export function toolVersion(): string {
  const manifest = fileURLToPath(new URL("../package.json", import.meta.url));
  return boundaryCast<{ version: string }>(JSON.parse(readFileSync(manifest, "utf8")), "json").version;
}

const defaultStores: StoreFactory = (config, credentials) =>
  s3Store({
    bucket: config.bucket,
    prefix: config.prefix,
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    requestChecksumCalculation: config.requestChecksumCalculation,
    accessKeyId: credentials?.accessKeyId,
    secretAccessKey: credentials?.secretAccessKey,
  });

async function credentialsOf(
  config: StorageConfig["credentials"],
  label: string,
  redactor: Redactor,
  env: NodeJS.ProcessEnv,
  run: CommandRunner | undefined,
): Promise<{ accessKeyId: string; secretAccessKey: string } | null> {
  if (config === undefined) return null;
  return {
    accessKeyId: await resolveCredential(config.accessKeyId, `${label}.accessKeyId`, redactor, env, run),
    secretAccessKey: await resolveCredential(config.secretAccessKey, `${label}.secretAccessKey`, redactor, env, run),
  };
}

async function loadTarget(
  env: Environment,
  options: RunOptions,
  root: string,
  clock: () => number,
  redactor: Redactor,
) {
  const { adapter, ...config } = env.target;
  const factory = options.targets?.[adapter] ?? (adapter === "local" ? localTarget : null);
  const deps = { root, clock, redact: (text: string): string => redactor.apply(text) };
  if (factory) return factory(config, deps);
  const dir = packageDir(adapter, root) ?? packageDir(adapter, fileURLToPath(new URL("..", import.meta.url)));
  if (dir === null)
    throw new OpsError(`target adapter ${adapter} is not installed`, 2, "target", {
      hint: fixedText`install it as a development dependency: pnpm add -D ${literal(adapter)}`,
    });
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(packageEntry(dir)).href);
  } catch (cause) {
    throw new OpsError(`cannot load target adapter ${adapter}: ${messageOf(cause)}`, 2, "target", { cause });
  }
  const create: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "createTarget") : undefined;
  if (typeof create !== "function")
    throw new OpsError(`target adapter ${adapter} exports no createTarget`, 2, "target");
  return boundaryCast<TargetFactory>(create, "host")(config, deps);
}

function readAnswers(file: string | null): Record<string, string> {
  if (file === null) return {};
  let value: unknown;
  try {
    value = parseJson(new Uint8Array(readFileSync(resolve(file))));
  } catch (cause) {
    throw new OpsError(`${file}: cannot read the answers file: ${describeFailure(cause)}`, 2, "--answers", { cause });
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.values(value).every((v) => typeof v === "string")
  )
    throw new OpsError(`${file}: answers must map question ids to strings`, 2, "--answers");
  return boundaryCast<Record<string, string>>(value, "json");
}

/** A prompt on the terminal, or undefined when stdin is not one. Ctrl-C at the prompt sends the process SIGINT; `signal` ends a pending question. */
export function terminalPrompt(signal?: AbortSignal): Prompt | undefined {
  if (!process.stdin.isTTY) return undefined;
  return async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    try {
      return await rl.question(question, signal ? { signal } : {});
    } finally {
      rl.close();
    }
  };
}

/** Loads environment `name`, or the only one when `name` is null, from the project's environments file; exit 2 when there is none or not that one. */
export function selectEnvironment(root: string, name: string | null): { envName: string; environment: Environment } {
  const environments = loadEnvironments(root);
  const names = Object.keys(environments);
  const envName = name ?? (names.length === 1 ? (names[0] ?? "") : "");
  const environment = environments[envName];
  if (names.length === 0)
    throw new OpsError("kestrel.environments.json names no environment", 2, "kestrel.environments.json");
  if (environment === undefined)
    throw new OpsError(
      envName === ""
        ? `--env is required (${names.join(", ")})`
        : `unknown environment ${envName} (${names.join(", ")})`,
      2,
      "--env",
    );
  return { envName, environment };
}

/** What {@link openContext} builds a context from, besides {@link RunOptions}. */
export interface ContextRequest {
  envName: string;
  environment: Environment;
  root: string;
  /** This process's run id, for the lock, the journal and the working directory. */
  runId: string;
  /** A writing command listens for SIGINT and SIGTERM and, unless it reads the places from a journal (`areas`), has its environment's prefixes checked. */
  writing: boolean;
  /**
   * How the settings of the environment and the areas of the host name the places of the files together. `checked`:
   * a contradiction or a place nobody names ends the command with exit 2. `settings`: a setting applies whatever the
   * host names, and a missing place ends the command only when it is needed, for a command that reads the places from
   * the journal of an update run. `reported`: a missing place ends the command only when it is needed.
   */
  areas: "checked" | "settings" | "reported";
  answersFile: string | null;
  yes: boolean;
  keep: boolean;
  project: OpsContext["project"];
  redactor: Redactor;
  out: Output;
  /** Collects the generations the command rebuilds without a checksum; default a new list. */
  uncheckedRebuilds?: UncheckedRebuild[];
}

/** A context for one command and what the command releases when it ends. */
export interface OpenedContext {
  ctx: OpsContext;
  /** The app's bucket reached with the app's own credentials, or null when the environment names none. */
  appStore(): Promise<ObjectStore | null>;
  /** The backup location's store without the interrupt guard, so the lock is released after a signal. */
  lockStore: ObjectStore;
  /** Removes the working directory unless it is kept and stops listening for signals. */
  close(): void;
}

/**
 * Builds the context of one command on environment `request.environment`: credentials, stores (guarded by the
 * interrupt of a writing command), target, working directory, journal of `request.runId` and the answer source.
 */
export async function openContext(options: RunOptions, request: ContextRequest): Promise<OpenedContext> {
  const { envName, environment, redactor, runId } = request;
  const clock = options.clock ?? Date.now;
  const env = options.env ?? process.env;
  const problems = request.writing && request.areas !== "settings" ? environmentProblems(environment) : [];
  if (problems.length > 0) throw new OpsError(`${ENVIRONMENTS_FILE}: ${problems.join("; ")}`, 2, ENVIRONMENTS_FILE);
  const {
    env: placed,
    findings,
    notice,
  } = request.areas === "settings"
    ? resolveEnvironment(
        environment,
        { unavailable: "this command does not ask them, and the journal names no place", ...options.host },
        true,
      )
    : resolveEnvironment(environment, options.host ?? {});
  const overlaps = environmentProblems(environment, placed.app.areas);
  if (request.areas === "checked") {
    if (findings.length > 0) throw areaError(findings);
    if (overlaps.length > 0) throw new OpsError(`${ENVIRONMENTS_FILE}: ${overlaps.join("; ")}`, 2, ENVIRONMENTS_FILE);
    if (notice !== null) request.out.warn(notice, { hint: AREAS_NOTICE_HINT });
  }
  const interrupt = new Interrupt();
  const stopListening = request.writing ? interrupt.listen(options.signals ?? process) : () => undefined;
  let workspace: Workspace | null = null;
  try {
    const stores = options.stores ?? defaultStores;
    const toolCredentials = await credentialsOf(
      environment.storage.credentials,
      `${envName}.storage.credentials`,
      redactor,
      env,
      options.runCommand,
    );
    const backupStorage = environment.backups.storage ?? environment.storage;
    const backupCredentials = environment.backups.storage
      ? await credentialsOf(
          backupStorage.credentials,
          `${envName}.backups.storage.credentials`,
          redactor,
          env,
          options.runCommand,
        )
      : toolCredentials;
    const app = stores(environment.storage, toolCredentials, "tool");
    const backups = environment.backups.storage ? stores(backupStorage, backupCredentials, "tool") : app;
    workspace = createWorkspace(options.stateRoot ?? stateDir(env), runId, request.keep);
    const target = await loadTarget(environment, options, request.root, clock, redactor);
    const journal = new Journal(
      runId,
      backups,
      environment.backups.prefix,
      redactor,
      clock,
      workspace.path("journal.jsonl"),
    );
    const ask = options.prompt ?? terminalPrompt(interrupt.signal);
    const prompt: Prompt | undefined =
      ask && ((question) => interrupt.race(ask(printableLines(redactor.apply(question)))));
    const ctx: OpsContext = {
      envName,
      env: placed,
      areaState: { findings, overlaps, notice },
      app: interruptible(app, interrupt),
      backups: interruptible(backups, interrupt),
      location: environment.backups.prefix,
      target,
      host: options.host ?? {},
      out: request.out,
      answers: { answers: readAnswers(request.answersFile), yes: request.yes, ...(prompt ? { prompt } : {}) },
      clock,
      redactor,
      workspace,
      runId,
      journal,
      tool: { name: "@michaelthielemann/kestrel-ops", version: toolVersion() },
      project: request.project,
      poll: options.poll ?? {},
      interrupt,
      readyTimeoutMs: options.readyTimeoutMs ?? updateSettings(environment).readyTimeoutSeconds * 1000,
      uncheckedRebuilds: request.uncheckedRebuilds ?? [],
      replicaSigningKey:
        environment.app.replicaSigningKey === undefined
          ? undefined
          : await resolveCredential(
              environment.app.replicaSigningKey,
              `${envName}.app.replicaSigningKey`,
              redactor,
              env,
              options.runCommand,
            ),
    };
    const opened = workspace;
    return {
      ctx,
      lockStore: backups,
      appStore: async () => {
        const appCredentials = await credentialsOf(
          environment.app.credentials,
          `${envName}.app.credentials`,
          redactor,
          env,
          options.runCommand,
        );
        return appCredentials === null ? null : stores(backupStorage, appCredentials, "app");
      },
      close: () => {
        opened.dispose();
        stopListening();
      },
    };
  } catch (error) {
    workspace?.dispose();
    stopListening();
    throw error;
  }
}

/** Runs one command line of `status`, `backup` or `restore` and returns its exit code. */
export async function runOps(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  const redactor = new Redactor();
  const stdout = options.stdout ?? ((t: string) => process.stdout.write(t));
  const stderr = options.stderr ?? ((t: string) => process.stderr.write(t));
  const json = argv.includes("--json");
  const out = createOutput(redactor, stdout, stderr, json);
  const uncheckedRebuilds: UncheckedRebuild[] = [];
  const emit = (name: string, payload: Record<string, unknown>): void => {
    if (json)
      stdout(
        printableLines(
          redactor.document(
            {
              schema: `kestrel-ops/${name}@1`,
              ...payload,
              ...(uncheckedRebuilds.length > 0 ? { uncheckedRebuilds } : {}),
            },
            2,
          ),
        ) + "\n",
      );
  };
  let cmd: Command;
  let parsed: Parsed;
  try {
    parsed = parse(argv);
    cmd = readCommand(parsed);
  } catch (error) {
    const message = messageOf(error);
    stderr(`error: ${message}\n${USAGE}\n`);
    emit("error", { ok: false, message, element: error instanceof OpsError ? (error.element ?? null) : null });
    return 2;
  }
  const root = resolve(options.cwd ?? process.cwd());
  const runId = hex(6);
  let opened: OpenedContext | null = null;
  let ctx: OpsContext | null = null;
  let lock: Lock | null = null;
  let writes = false;
  try {
    const { envName, environment } = selectEnvironment(root, flagValue(parsed, "--env"));
    const named =
      cmd.name === "backup-verify"
        ? cmd.id
        : cmd.name === "restore" || cmd.name === "restore-local"
          ? cmd.backupId
          : null;
    const owner = named === null ? null : parseBackupId(named)?.env;
    if (named !== null && owner !== envName)
      throw usage(`backup ${named} belongs to environment ${owner ?? "?"}, not ${envName}`, named);
    const name = cmd.name === "restore-local" || cmd.name === "restore-at" ? "restore" : cmd.name;
    const writing = name !== "status" && name !== "backup-list";
    opened = await openContext(options, {
      envName,
      environment,
      root,
      runId,
      writing,
      areas: writing && name !== "backup-verify" ? "checked" : "reported",
      answersFile: flagValue(parsed, "--answers"),
      yes: parsed.flags.has("--yes"),
      keep: parsed.flags.has("--keep"),
      project:
        options.project ??
        (cmd.name === "backup-create" || cmd.name === "restore" || cmd.name === "restore-at"
          ? projectFacts(root)
          : { versions: {}, lockfileSha256: null }),
      redactor,
      out,
      uncheckedRebuilds,
    });
    ctx = opened.ctx;
    const { journal } = ctx;
    const appStore = (): Promise<ObjectStore | null> => opened?.appStore() ?? Promise.resolve(null);
    const finish = async (ok: boolean, data: Record<string, unknown>): Promise<void> => {
      await journal
        .finish(ok, data)
        .catch((cause: unknown) =>
          out.warn(
            `the end entry of the journal could not be written: ${messageOf(cause)}; the run counts as open for two hours`,
            notesOf(cause),
          ),
        );
    };
    writes = writing;
    if (writes) {
      await journal.record("run", "started", { command: name, env: envName });
      if (parsed.flags.has("--break-lock")) await breakLocks(ctx, runId);
      lock = await acquireLock(opened.lockStore, ctx.location, runId, name, ctx.clock, ctx.poll);
    }
    switch (cmd.name) {
      case "status": {
        const report = await status(ctx, await appStore());
        out.info(
          `${envName}: target ${report.target.state} (${report.target.instances} instance(s)), replica ${report.replica.newest ?? "empty"}${report.replica.sealed ? " sealed" : ""}, runtime ${report.replica.runtime ?? "unknown"}`,
        );
        out.info(
          `backups: ${report.backups.length}, open runs: ${report.openRuns.length}, held locks: ${report.locks.length}, clock skew ${Math.round(report.clockSkewMs / 1000)} s, protected from the app: ${report.protectedFromApp}`,
        );
        out.info(fixedText`files: ${describeAreas(report.areas)}; other stored files: ${amountOf(report.stored)}`);
        for (const warning of report.warnings) out.warn(warning);
        for (const problem of report.problems) out.warn(problem);
        emit("status", { ok: report.problems.length === 0, ...report });
        return report.problems.length === 0 ? 0 : 1;
      }
      case "backup-list": {
        const list = await listBackups(ctx);
        for (const b of list)
          out.info(
            `${b.id}  ${b.complete ? (b.verified === true ? `verified${b.lacksFiles ? ", but it lacks stored files (backup verify names them)" : ""}` : b.verified === false ? "FAILED verification" : "unverified") : "incomplete"}${b.pinnedBy.length > 0 ? `  pinned by ${b.pinnedBy.join(", ")}` : ""}`,
          );
        emit("backup-list", { ok: true, backups: list });
        return 0;
      }
      case "backup-create": {
        await warnMovedAreas(ctx);
        const result = await createBackup(ctx, {
          kind: cmd.kind,
          mode: cmd.freeze ? { kind: "freeze" } : { kind: "live" },
        });
        out.info(
          `backup ${result.id}: db ${result.manifest.db?.bytes ?? 0} bytes, ${result.manifest.blobs.count} original(s), ${result.manifest.site.count} delivery key(s), ${result.manifest.stored?.count ?? 0} other stored file(s), seal ${result.manifest.source.seal}, verified`,
        );
        const { secrets, ...manifest } = result.manifest;
        const stale = result.replica?.stale === true;
        if (stale) out.warn(result.replica?.message ?? "");
        const failed = stale && result.replica?.configured === true;
        await finish(true, { backupId: result.id });
        emit("backup-create", {
          ok: !failed,
          id: result.id,
          manifest: { ...manifest, secretNames: Object.keys(secrets?.fingerprints ?? {}) },
          verification: result.verification,
          ...(result.replica === undefined
            ? {}
            : {
                replica: {
                  generation: result.replica.generation,
                  lastFrameAt: result.replica.lastFrameAt,
                  ageMs: result.replica.ageMs,
                },
              }),
        });
        return failed ? 1 : 0;
      }
      case "backup-verify": {
        const result = await verifyBackup(ctx, cmd.id);
        for (const p of result.problems) out.error(`${p.element}: ${p.message}`);
        for (const { element, message } of result.lacks) out.warn(fixedText`${element}: ${message}`);
        out.info(
          `backup ${cmd.id}: ${result.ok ? verifiedText(result) : "FAILED"} (${result.checked.tables} tables, ${result.checked.blobs} originals, ${result.checked.site} delivery keys, ${result.checked.stored} other stored files, ${result.checked.sampled} hashed)`,
        );
        await finish(result.ok, { backupId: cmd.id });
        emit("backup-verify", { ok: result.ok, verification: result });
        return result.ok ? 0 : 1;
      }
      case "backup-prune": {
        const result = await prune(ctx, cmd.dryRun);
        out.info(
          fixedText`${cmd.dryRun ? literal("would remove") : literal("removed")} ${result.backups.length} backup(s) and ${result.objects.length} object(s)${result.savedCode.length > 0 ? fixedText`, and ${result.savedCode.length} file(s) of saved code or recorded configuration` : literal("")}${result.runs.length > 0 ? fixedText`, and the journal and lock trail of ${result.runs.length} finished run(s)` : literal("")}; kept ${result.kept.length}`,
        );
        for (const key of result.savedCode) out.info(`  ${key}`);
        await finish(true, {});
        emit("backup-prune", { ok: true, ...result });
        return 0;
      }
      case "restore-local": {
        const result = await restoreToLocal(ctx, {
          dir: cmd.dir,
          backupId: cmd.backupId,
          withMedia: cmd.withMedia,
          keepSessions: cmd.keepSessions,
          scrubAccounts: cmd.scrubAccounts,
          ...(cmd.point === null ? {} : { point: cmd.point }),
        });
        out.info(
          `wrote ${result.file} (${result.sessionsDeleted} session(s) removed, ${result.originals} original(s))`,
        );
        if (result.scrubbed !== null)
          out.info(
            `removed ${result.scrubbed.authn_users} account(s), ${result.scrubbed.mfa_factors} second factor(s), ${result.scrubbed.audit_entries} audit entr${result.scrubbed.audit_entries === 1 ? "y" : "ies"} and ${result.scrubbed.events_queue} queued event(s) from the copy`,
          );
        await finish(true, {});
        emit("restore-local", { ok: true, ...result });
        return 0;
      }
      case "restore": {
        const result = await restoreBackup(ctx, { backupId: cmd.backupId, noSafetyBackup: cmd.noSafetyBackup });
        if (result.safetyBackup !== null)
          await unpin(ctx, result.safetyBackup, runId).catch((cause: unknown) =>
            out.warn(
              `the pre-restore backup ${result.safetyBackup ?? ""} could not be released, so backup prune keeps it until this run no longer counts as open: ${messageOf(cause)}`,
              notesOf(cause),
            ),
          );
        out.info(
          result.noop
            ? `restore of ${cmd.backupId}: nothing to do`
            : `restored ${cmd.backupId}: ${result.originalsRestored.length} original(s) copied back, delivery ${result.delivery.written.length} written / ${result.delivery.removed.length} removed, ${result.stored.written.length} other stored file(s) copied back, ${result.sessionsDeleted} session(s) ended${result.promoted ? `, generation ${result.promoted.generation} (${result.acknowledgement ?? "unconfirmed"})` : ""}`,
        );
        await finish(true, { backupId: cmd.backupId });
        emit("restore", { ok: true, ...result });
        return 0;
      }
      case "restore-at": {
        const result = await restoreAt(ctx, { ...cmd.point, noSafetyBackup: cmd.noSafetyBackup });
        if (result.safetyBackup !== null)
          await unpin(ctx, result.safetyBackup, runId).catch((cause: unknown) =>
            out.warn(
              `the pre-restore backup ${result.safetyBackup ?? ""} could not be released, so backup prune keeps it until this run no longer counts as open: ${messageOf(cause)}`,
              notesOf(cause),
            ),
          );
        out.info(
          `restored generation ${result.point.generation} up to ${new Date(result.point.lastFrameAt).toISOString()}: ${result.sessionsDeleted} session(s) ended${result.promoted ? `, generation ${result.promoted.generation} (${result.acknowledgement ?? "unconfirmed"})` : ""}`,
        );
        await finish(true, { generation: result.point.generation, at: result.point.lastFrameAt });
        emit("restore", { ok: true, ...result });
        return 0;
      }
    }
    throw usage("unknown command");
  } catch (caught) {
    const error = ctx === null ? caught : await failureOf(ctx, caught);
    const { message, code, element, backupId, exitCode } = reportFailure(out, error, COMMANDS[cmd.name].label);
    if (ctx !== null && writes) await ctx.journal.finish(false, { message }).catch(() => undefined);
    emit("error", {
      ok: false,
      message,
      ...(code === undefined ? {} : { code }),
      element,
      ...(backupId === undefined ? {} : { backupId }),
    });
    return exitCode;
  } finally {
    await lock?.release().catch(() => undefined);
    opened?.close();
  }
}
