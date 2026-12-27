import type { BootProblem, BootWarning, ModuleWarning, NotChecked } from "@michaelthielemann/kestrel";
import type { HostProblem, LoadIssue } from "@michaelthielemann/kestrel-upgrade/plugin";
import { describeUnsetEnv, type UnsetEnvRead } from "@michaelthielemann/kestrel-upgrade/project";
import { parseStrict } from "../args.ts";
import { isFile } from "../databaseCopy.ts";
import { type ContentNote, inspectProject, type PluginInfo } from "../inspectProject.ts";
import { COMMAND_USAGE, cliVersion } from "../usage.ts";

/** The warning for environment variables without a value that the project's files read while it loaded. */
export interface UnsetEnvWarning {
  code: "config/unset-env";
  variables: UnsetEnvRead[];
  message: string;
}

/** A warning that stops a deploy, which `kestrel check --db` reports as an error. */
export type DatabaseProblem = ModuleWarning & { severity: "error" };

/** `kestrel check --json`, `schema: 1`. */
export interface CheckReport {
  schema: 1;
  tool: { name: "kestrel"; version: string };
  project: { root: string; kind: string; installed: Record<string, string> };
  plugins: PluginInfo[];
  issues: LoadIssue[];
  errors: BootProblem[];
  warnings: (BootWarning | UnsetEnvWarning)[];
  /** What is worth knowing and no fault: warnings of a module (`ModuleWarning.note`) and stored content the site no longer declares; `--fail-on warning` does not fail on them. */
  notes: (ModuleWarning | ContentNote)[];
  notChecked: NotChecked[];
  host: HostProblem[];
  sandbox: { rewritten: readonly string[]; consented: readonly string[]; outside: readonly string[] };
  /** Present with `--db`: the database the project was started on and the warnings that stop a deploy, as errors. */
  db?: { file: string; problems: DatabaseProblem[] };
}

/** Splits the warnings a module marked `stopsDeploy` from the others. */
export function splitDeployStoppers<T extends BootWarning | UnsetEnvWarning>(
  warnings: readonly T[],
): { stoppers: DatabaseProblem[]; rest: T[] } {
  const stoppers: DatabaseProblem[] = [];
  const rest: T[] = [];
  for (const warning of warnings) {
    if (warning.code === "module-warning" && warning.stopsDeploy === true)
      stoppers.push({ ...warning, severity: "error" });
    else rest.push(warning);
  }
  return { stoppers, rest };
}

const isNote = (warning: BootWarning | UnsetEnvWarning): warning is ModuleWarning =>
  warning.code === "module-warning" && warning.note === true;

function unsetEnvWarnings(variables: UnsetEnvRead[]): UnsetEnvWarning[] {
  return variables.length === 0 ? [] : [{ code: "config/unset-env", variables, message: describeUnsetEnv(variables) }];
}

function fail(message: string): number {
  process.stderr.write(`kestrel check: ${message}\n\n${COMMAND_USAGE.check ?? ""}\n`);
  return 2;
}

function where(parts: Record<string, string | undefined>): string {
  return Object.entries(parts)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key} ${value ?? ""}`)
    .join(" · ");
}

function warningLines(severity: "warning" | "note", warning: BootWarning | UnsetEnvWarning | ContentNote): string[] {
  const record: Record<string, unknown> = { ...warning };
  const text = (key: string): string | undefined => (typeof record[key] === "string" ? record[key] : undefined);
  const detail = where({
    pipeline: text("pipeline"),
    step: text("step"),
    event: text("event"),
    module: text("module"),
    check: text("check"),
  });
  const lines = [`${severity.padEnd(8)} ${warning.code.padEnd(17)} ${detail}`.trimEnd(), `         ${warning.message}`];
  return text("hint") === undefined ? lines : [...lines, `         hint: ${text("hint")}`];
}

export function renderHuman(report: CheckReport): string {
  const lines: string[] = [];
  const plugins =
    report.plugins.length === 0 ? "none" : report.plugins.map((p) => `${p.package} ${p.version}`).join(", ");
  lines.push(
    `kestrel check · ${report.project.root} · kind ${report.project.kind} · kestrel ${report.project.installed["@michaelthielemann/kestrel"] ?? "unknown"} · plugins: ${plugins}`,
  );
  for (const issue of report.issues) {
    lines.push(`error    load-failed       ${where({ file: issue.file, module: issue.use })}`);
    lines.push(`         ${issue.message}`);
  }
  for (const problem of report.errors) {
    lines.push(
      `error    ${problem.code.padEnd(17)} ${where({ pipeline: problem.pipeline, step: problem.step, module: problem.module ?? problem.owner })}`,
    );
    lines.push(`         ${problem.reason}`);
  }
  for (const problem of report.db?.problems ?? []) {
    lines.push(`error    ${problem.check.padEnd(17)} ${where({ module: problem.module, pipeline: problem.pipeline })}`);
    lines.push(`         ${problem.message}`);
    if (problem.hint !== undefined) lines.push(`         hint: ${problem.hint}`);
  }
  for (const problem of report.host) {
    lines.push(
      `${problem.severity.padEnd(8)} ${problem.code.padEnd(17)} ${where({ pipeline: problem.pipeline, module: problem.module ?? problem.owner, file: problem.file })}`,
    );
    lines.push(`         ${problem.reason}`);
    if (problem.hint !== undefined) lines.push(`         hint: ${problem.hint}`);
  }
  for (const warning of report.warnings) lines.push(...warningLines("warning", warning));
  for (const note of report.notes) lines.push(...warningLines("note", note));
  for (const item of report.notChecked) {
    const hint = report.sandbox.outside.includes(item.name) ? `; run with --run-setup ${item.name}` : "";
    lines.push(`skipped  ${item.kind} ${item.name} — ${item.because}${hint}`);
  }
  const errors =
    report.issues.length +
    report.errors.length +
    (report.db?.problems.length ?? 0) +
    report.host.filter((h) => h.severity === "error").length;
  const warnings = report.warnings.length + report.host.filter((h) => h.severity === "warning").length;
  const notes =
    report.notes.length === 0 ? "" : ` · ${report.notes.length} note${report.notes.length === 1 ? "" : "s"}`;
  const notChecked = report.notChecked.length === 0 ? "" : ` · ${report.notChecked.length} not checked`;
  lines.push(
    `${errors + warnings} problems: ${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}${notes}${notChecked}`,
  );
  return lines.join("\n");
}

function exitCode(report: CheckReport, failOn: "error" | "warning"): number {
  const errors =
    report.issues.length +
    report.errors.length +
    (report.db?.problems.length ?? 0) +
    report.host.filter((h) => h.severity === "error").length;
  if (errors > 0) return 1;
  if (failOn === "warning" && (report.warnings.length > 0 || report.notChecked.length > 0 || report.host.length > 0))
    return 1;
  return 0;
}

function print(report: CheckReport, json: boolean): void {
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : renderHuman(report)}\n`);
}

/** `kestrel check`: the project's boot check, without starting it. */
export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseStrict(
    argv,
    {
      root: "string",
      json: "boolean",
      "fail-on": "string",
      "run-setup": "repeat",
      "no-plugins": "boolean",
      db: "string",
    },
    0,
  );
  if (!parsed.ok) return fail(parsed.error);
  const { args } = parsed;
  const failOn = args.strings.get("fail-on") ?? "error";
  if (failOn !== "error" && failOn !== "warning") return fail(`--fail-on takes error or warning, not "${failOn}"`);
  const json = args.booleans.has("json");
  const db = args.strings.get("db");
  if (db !== undefined && !isFile(db)) return fail(`--db "${db}" is not a file`);
  const result = await inspectProject({
    root: args.strings.get("root") ?? ".",
    runSetup: args.repeated.get("run-setup") ?? [],
    noPlugins: args.booleans.has("no-plugins"),
    ...(db === undefined ? {} : { db }),
  });
  const tool = { name: "kestrel" as const, version: cliVersion() };
  if (!result.ok) {
    if (result.kind === "refused") {
      process.stderr.write(`kestrel check: ${result.message}\n`);
      return 2;
    }
    const host = result.outdated.map((o): HostProblem => ({
      code: "deps/host-outdated",
      severity: "error",
      owner: o.package,
      module: o.package,
      reason: o.message,
    }));
    const report: CheckReport = {
      schema: 1,
      tool,
      project: { root: result.root, kind: "unknown", installed: result.installed },
      plugins: [],
      issues: [],
      errors: [],
      warnings: [],
      notes: [],
      notChecked: [],
      host,
      sandbox: { rewritten: [], consented: [], outside: [] },
    };
    print(report, json);
    return 1;
  }
  const { prepared, bootCheck, host, notes, dbRefusal } = result.value;
  if (dbRefusal !== undefined) return fail(dbRefusal);
  const box = prepared.box;
  const all = [...(bootCheck?.warnings ?? []), ...unsetEnvWarnings(prepared.unsetEnv)];
  const { stoppers, rest } = db === undefined ? { stoppers: [], rest: all } : splitDeployStoppers(all);
  const report: CheckReport = {
    schema: 1,
    tool,
    project: { root: prepared.root, kind: prepared.kind, installed: prepared.installed },
    plugins: prepared.plugins,
    issues: prepared.issues,
    errors: bootCheck?.errors ?? [],
    warnings: rest.filter((warning) => !isNote(warning)),
    notes: [...rest.filter(isNote), ...notes],
    notChecked: bootCheck?.notChecked ?? [],
    host,
    sandbox: { rewritten: box?.rewritten ?? [], consented: box?.consented ?? [], outside: box?.outside ?? [] },
    ...(db === undefined ? {} : { db: { file: db, problems: stoppers } }),
  };
  print(report, json);
  return exitCode(report, failOn);
}
