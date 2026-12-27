import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStrict, type StrictArgs } from "../args.ts";
import { writeLines } from "../output.ts";
import { secretReader } from "../password.ts";
import {
  parsePathOption,
  resolveOperations,
  TransferClient,
  TransferError,
  type Operation,
  type TransferKind,
  type TransferStep,
} from "../transfer/client.ts";
import { runExport } from "../transfer/export.ts";
import { noteLines, outcomeLine, runImport, type ConfirmLoss, type ImportChoice } from "../transfer/import.ts";
import type { Reporter } from "../transfer/jobs.ts";
import { describeThrown, linesOf } from "../thrown.ts";
import { COMMAND_USAGE } from "../usage.ts";

const FLAGS = {
  url: "string",
  user: "string",
  email: "string",
  code: "string",
  openapi: "string",
  path: "repeat",
  poll: "string",
  json: "boolean",
  out: "string",
  content: "repeat",
  media: "boolean",
  users: "boolean",
  locale: "repeat",
  mode: "string",
  conflict: "string",
  "include-broken": "boolean",
  "remove-hidden-blocks": "boolean",
  "remove-undeclared": "boolean",
  "omit-hidden-blocks": "boolean",
  "part-bytes": "string",
  report: "string",
  yes: "boolean",
  force: "boolean",
} as const;

const EXPORT_STEPS: TransferStep[] = ["authn.login", "transfer.startExport", "transfer.job", "transfer.exportPart"];
const IMPORT_STEPS: TransferStep[] = [
  "authn.login",
  "transfer.createUpload",
  "transfer.uploadPart",
  "transfer.stage",
  "transfer.check",
  "transfer.job",
  "transfer.confirm",
  "transfer.report",
];
const DEFAULT_PART_BYTES = 4 * 1024 * 1024;

class UsageError extends Error {}

function positiveInt(args: StrictArgs, name: string, fallback: number): number {
  const raw = args.strings.get(name);
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new UsageError(`--${name} must be a positive whole number`);
  return Number(raw);
}

function oneOf<T extends string>(args: StrictArgs, name: string, values: readonly T[], fallback: T | undefined): T {
  const raw = args.strings.get(name) ?? fallback;
  const found = values.find((value) => value === raw);
  if (found === undefined) throw new UsageError(`--${name} must be ${values.join(" or ")}`);
  return found;
}

function givenPaths(args: StrictArgs): Map<string, Operation> {
  const paths = new Map<string, Operation>();
  for (const value of args.repeated.get("path") ?? []) {
    const parsed = parsePathOption(value);
    if (parsed === undefined)
      throw new UsageError(
        `--path "${value}" must read <step>=<METHOD> <path>, e.g. "transfer.job=GET /transfer/jobs/{id}"`,
      );
    paths.set(parsed.step, parsed.operation);
  }
  return paths;
}

function credentialsField(args: StrictArgs): Record<string, string> {
  const user = args.strings.get("user");
  const email = args.strings.get("email");
  if ((user === undefined) === (email === undefined))
    throw new UsageError("give the account with either --user <name> or --email <address>");
  return { ...(user === undefined ? {} : { username: user }), ...(email === undefined ? {} : { email }) };
}

async function askYes(question: string): Promise<boolean> {
  if (process.stdin.isTTY !== true) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await prompt.question(`${question} Type "yes" to go on: `)).trim() === "yes";
  } finally {
    prompt.close();
  }
}

function confirmer(args: StrictArgs): ConfirmLoss {
  return async (lines) => {
    writeLines(process.stderr, lines);
    if (args.booleans.has("yes")) return true;
    if (await askYes("Replace them?")) return true;
    if (process.stdin.isTTY !== true) writeLines(process.stderr, ["run the command again with --yes to replace them"]);
    return false;
  };
}

async function allowWrite(args: StrictArgs, file: string): Promise<string> {
  if (!existsSync(file) || args.booleans.has("force")) return file;
  if (await askYes(`${file} exists.`)) return file;
  throw new TransferError(`${file} exists, so nothing was written`, { hint: "give --force to replace it" });
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

function serverBase(args: StrictArgs): string {
  const raw = args.strings.get("url");
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new UsageError("--url must name the server, e.g. https://example.org");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new UsageError("--url must name the server, e.g. https://example.org");
  if (url.protocol === "http:" && !LOOPBACK.test(url.hostname))
    throw new UsageError(
      `--url ${url.origin} sends the password unencrypted; use https, plain http only for this machine (localhost)`,
    );
  return `${url.origin}${url.pathname}`.replace(/(?<!\/)\/+$/, "");
}

async function signIn(args: StrictArgs, kind: TransferKind, steps: readonly TransferStep[]): Promise<TransferClient> {
  const base = serverBase(args);
  const credentials = credentialsField(args);
  const operations = await resolveOperations(base, steps, givenPaths(args), args.strings.get("openapi"), {
    optional: kind === "export" ? ["authn.logout", "transfer.report"] : ["authn.logout"],
    kind,
  });
  const secret = secretReader(process.stdin, process.stderr);
  const password = await secret("Password: ");
  const client = new TransferClient(base, operations);
  const given = args.strings.get("code");
  try {
    await client.login({ ...credentials, password, ...(given === undefined ? {} : { code: given }) });
  } catch (error) {
    if (!(error instanceof TransferError) || error.code !== "SECOND_FACTOR_REQUIRED" || given !== undefined)
      throw error;
    await client.login({ ...credentials, password, code: await secret("Code of the second factor: ") });
  }
  return client;
}

async function signedIn<T>(
  args: StrictArgs,
  kind: TransferKind,
  steps: readonly TransferStep[],
  work: (client: TransferClient) => Promise<T>,
): Promise<T> {
  const client = await signIn(args, kind, steps);
  try {
    return await work(client);
  } finally {
    await client.logout();
  }
}

async function exportCommand(args: StrictArgs, reporter: Reporter): Promise<number> {
  const choice = {
    content: args.repeated.get("content") ?? [],
    media: args.booleans.has("media"),
    users: args.booleans.has("users"),
    locales: args.repeated.get("locale") ?? [],
    omitHiddenBlocks: args.booleans.has("omit-hidden-blocks"),
  };
  if (choice.content.length === 0 && !choice.media && !choice.users)
    throw new UsageError("choose what to export: --content <collection>, --media or --users");
  const out = args.strings.get("out");
  const given = out === undefined ? undefined : await allowWrite(args, resolve(out));
  const target = async (id: string): Promise<string> => given ?? allowWrite(args, resolve(`kestrel-export-${id}.zip`));
  const result = await signedIn(args, "export", EXPORT_STEPS, (client) => runExport(client, choice, target, reporter));
  if (args.booleans.has("json"))
    writeLines(process.stdout, [
      JSON.stringify({
        file: result.file,
        size: result.size,
        sha256: result.sha256,
        counts: result.job.counts ?? null,
      }),
    ]);
  else writeLines(process.stdout, [`wrote ${result.file} (${result.size} bytes, sha256 ${result.sha256})`]);
  return 0;
}

async function importCommand(args: StrictArgs, file: string | undefined, reporter: Reporter): Promise<number> {
  if (file === undefined) throw new UsageError("name the transfer file to import");
  const choice: ImportChoice = {
    mode: oneOf(args, "mode", ["migration", "import"], undefined),
    conflictMode: oneOf(args, "conflict", ["skip", "overwrite", "stop"], "skip"),
    includeBroken: args.booleans.has("include-broken"),
    removeHiddenBlocks: args.booleans.has("remove-hidden-blocks"),
    removeUndeclared: args.booleans.has("remove-undeclared"),
    omitHiddenBlocks: args.booleans.has("omit-hidden-blocks"),
    partBytes: positiveInt(args, "part-bytes", DEFAULT_PART_BYTES),
  };
  if (choice.removeHiddenBlocks && choice.conflictMode !== "overwrite")
    throw new UsageError("--remove-hidden-blocks takes effect only with --conflict overwrite");
  const path = resolve(file);
  if (!existsSync(path)) throw new UsageError(`${file} does not exist`);
  const result = await signedIn(args, "import", IMPORT_STEPS, (client) =>
    runImport(client, path, choice, confirmer(args), reporter),
  );
  const failed = result.report.filter((line) => isRecord(line) && line.outcome === "failed").length;
  const reportFile = args.strings.get("report");
  if (reportFile !== undefined) writeFileSync(resolve(reportFile), `${JSON.stringify(result.report, null, 2)}\n`);
  if (args.booleans.has("json"))
    writeLines(process.stdout, [
      JSON.stringify({ job: result.job.id, summary: result.job.summary ?? null, report: result.report }),
    ]);
  else writeLines(process.stdout, [outcomeLine(result.report), ...noteLines(result.report)]);
  return failed > 0 ? 1 : 0;
}

function refuse(message: string): number {
  writeLines(process.stderr, [`kestrel transfer: ${message}`, "", ...(COMMAND_USAGE.transfer ?? "").split("\n")]);
  return 2;
}

/** `kestrel transfer export|import`: an HTTP client of a running server's transfer operations, signed in as an existing account. */
export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseStrict(argv, FLAGS, 2);
  if (!parsed.ok) return refuse(parsed.error);
  const { args } = parsed;
  const [sub, file] = args.positionals;
  try {
    const reporter: Reporter = { progress: process.stderr, pollMs: positiveInt(args, "poll", 1000) };
    if (sub === "export" && file === undefined) return await exportCommand(args, reporter);
    if (sub === "import") return await importCommand(args, file, reporter);
    throw new UsageError(sub === undefined ? "name export or import" : `unknown subcommand "${sub}"`);
  } catch (error) {
    if (error instanceof UsageError) return refuse(error.message);
    const [message = "", ...below] = linesOf(
      error instanceof TransferError ? error : describeThrown(`the ${sub ?? "command"}`, error),
    );
    writeLines(process.stderr, [`kestrel transfer: ${message}`, ...below]);
    return 1;
  }
}
