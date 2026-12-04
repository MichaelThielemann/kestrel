import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStrict, type StrictArgs } from "../args.ts";
import { readSecret } from "../password.ts";
import { parsePathOption, resolveOperations, TransferClient, TransferError, type Operation, type TransferStep } from "../transfer/client.ts";
import { runExport } from "../transfer/export.ts";
import { runImport, type ConfirmLoss, type ImportChoice } from "../transfer/import.ts";
import type { Reporter } from "../transfer/jobs.ts";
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
  "part-bytes": "string",
  report: "string",
  yes: "boolean",
} as const;

const EXPORT_STEPS: TransferStep[] = ["authn.login", "transfer.startExport", "transfer.job", "transfer.exportPart"];
const IMPORT_STEPS: TransferStep[] = ["authn.login", "transfer.createUpload", "transfer.uploadPart", "transfer.stage", "transfer.check", "transfer.job", "transfer.confirm", "transfer.report"];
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
    if (parsed === undefined) throw new UsageError(`--path "${value}" must read <step>=<METHOD> <path>, e.g. "transfer.job=GET /transfer/jobs/{id}"`);
    paths.set(parsed.step, parsed.operation);
  }
  return paths;
}

function credentialsField(args: StrictArgs): Record<string, string> {
  const user = args.strings.get("user");
  const email = args.strings.get("email");
  if ((user === undefined) === (email === undefined)) throw new UsageError("give the account with either --user <name> or --email <address>");
  const code = args.strings.get("code");
  return { ...(user === undefined ? {} : { username: user }), ...(email === undefined ? {} : { email }), ...(code === undefined ? {} : { code }) };
}

function confirmer(args: StrictArgs): ConfirmLoss {
  return async (lines) => {
    process.stderr.write(`${lines.join("\n")}\n`);
    if (args.booleans.has("yes")) return true;
    if (process.stdin.isTTY !== true) {
      process.stderr.write("run the command again with --yes to replace them\n");
      return false;
    }
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await prompt.question('Type "yes" to replace them: ')).trim() === "yes";
    } finally {
      prompt.close();
    }
  };
}

async function signIn(args: StrictArgs, steps: readonly TransferStep[]): Promise<TransferClient> {
  const url = args.strings.get("url");
  if (url === undefined || !/^https?:\/\//.test(url)) throw new UsageError("--url must name the server, e.g. https://example.org");
  const credentials = credentialsField(args);
  const base = url.replace(/\/+$/, "");
  const operations = await resolveOperations(base, steps, givenPaths(args), args.strings.get("openapi"));
  const password = await readSecret(process.stdin, process.stderr, "Password: ");
  const client = new TransferClient(base, operations);
  await client.login({ ...credentials, password });
  return client;
}

async function exportCommand(args: StrictArgs, reporter: Reporter): Promise<number> {
  const choice = { content: args.repeated.get("content") ?? [], media: args.booleans.has("media"), users: args.booleans.has("users"), locales: args.repeated.get("locale") ?? [] };
  if (choice.content.length === 0 && !choice.media && !choice.users) throw new UsageError("choose what to export: --content <collection>, --media or --users");
  const out = args.strings.get("out");
  const client = await signIn(args, EXPORT_STEPS);
  const result = await runExport(client, choice, (id) => resolve(out ?? `kestrel-export-${id}.zip`), reporter);
  if (args.booleans.has("json")) process.stdout.write(`${JSON.stringify({ file: result.file, size: result.size, sha256: result.sha256, counts: result.job.counts ?? null })}\n`);
  else process.stdout.write(`wrote ${result.file} (${result.size} bytes, sha256 ${result.sha256})\n`);
  return 0;
}

async function importCommand(args: StrictArgs, file: string | undefined, reporter: Reporter): Promise<number> {
  if (file === undefined) throw new UsageError("name the transfer file to import");
  const choice: ImportChoice = {
    mode: oneOf(args, "mode", ["migration", "import"], undefined),
    conflictMode: oneOf(args, "conflict", ["skip", "overwrite", "stop"], "skip"),
    includeBroken: args.booleans.has("include-broken"),
    partBytes: positiveInt(args, "part-bytes", DEFAULT_PART_BYTES),
  };
  const data = new Uint8Array(readFileSync(resolve(file)));
  const client = await signIn(args, IMPORT_STEPS);
  const result = await runImport(client, data, choice, confirmer(args), reporter);
  const failed = result.report.filter((line) => isRecord(line) && line.outcome === "failed").length;
  const reportFile = args.strings.get("report");
  if (reportFile !== undefined) writeFileSync(resolve(reportFile), `${JSON.stringify(result.report, null, 2)}\n`);
  if (args.booleans.has("json")) process.stdout.write(`${JSON.stringify({ job: result.job.id, summary: result.job.summary ?? null, report: result.report })}\n`);
  else process.stdout.write(`imported ${result.report.length - failed} of ${result.report.length} entries${failed > 0 ? `, ${failed} failed` : ""}\n`);
  return failed > 0 ? 1 : 0;
}

/** `kestrel transfer export|import`: an HTTP client of a running server's transfer operations, signed in as an existing account. */
export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseStrict(argv, FLAGS, 2);
  const usage = COMMAND_USAGE.transfer ?? "";
  if (!parsed.ok) {
    process.stderr.write(`kestrel transfer: ${parsed.error}\n\n${usage}\n`);
    return 2;
  }
  const { args } = parsed;
  const [sub, file] = args.positionals;
  try {
    const reporter: Reporter = { progress: process.stderr, pollMs: positiveInt(args, "poll", 1000) };
    if (sub === "export" && file === undefined) return await exportCommand(args, reporter);
    if (sub === "import") return await importCommand(args, file, reporter);
    throw new UsageError(sub === undefined ? "name export or import" : `unknown subcommand "${sub}"`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`kestrel transfer: ${error.message}\n\n${usage}\n`);
      return 2;
    }
    if (error instanceof TransferError) {
      process.stderr.write(`kestrel transfer: ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`kestrel transfer: ${message}\n`);
    return 1;
  }
}
