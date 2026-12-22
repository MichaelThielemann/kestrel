import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostFacts, type HostFacts } from "../hostFacts.ts";
import { inspectProject, type Inspection, type PrepareFailure } from "../inspectProject.ts";
import { splitDeployStoppers } from "./check.ts";
import { OPS_PACKAGE, runOpsCommand } from "../ops.ts";
import { COMMAND_USAGE } from "../usage.ts";

/** What the update assistant asks of a copy of the data: the problems that stop a deploy and, when the release refused to start on it, why. */
export interface DatabaseCheckResult {
  problems: Array<{ module: string; check: string; message: string }>;
  refusal: string | null;
}

type UpdateRunner = (argv: readonly string[], options: { host: HostFacts; checkDatabase: (database: string) => Promise<DatabaseCheckResult> }) => Promise<number>;

const isRunner = (value: unknown): value is UpdateRunner => typeof value === "function";

async function projectRunUpdate(root: string): Promise<UpdateRunner | null> {
  for (const base of [join(root, "package.json"), import.meta.url]) {
    let file: string;
    try {
      file = createRequire(base).resolve(`${OPS_PACKAGE}/run`);
    } catch {
      continue;
    }
    const runUpdate: unknown = Reflect.get(Object(await import(pathToFileURL(file).href)), "runUpdate");
    return isRunner(runUpdate) ? runUpdate : null;
  }
  return null;
}

/** What starting the project on a copy of its data found, as the update assistant takes it. */
export function databaseCheckResult(result: { ok: true; value: Inspection } | PrepareFailure): DatabaseCheckResult {
  if (!result.ok) return { problems: [], refusal: result.kind === "refused" ? result.message : result.outdated.map((o) => o.message).join("; ") };
  const { prepared, bootCheck, dbRefusal } = result.value;
  if (dbRefusal !== undefined) return { problems: [], refusal: dbRefusal };
  const refused = [...prepared.issues.map((issue) => issue.message), ...(bootCheck?.errors ?? []).map((problem) => `${problem.code}: ${problem.reason}`)];
  if (refused.length > 0) return { problems: [], refusal: refused.join("; ") };
  return { problems: splitDeployStoppers(bootCheck?.warnings ?? []).stoppers.map((p) => ({ module: p.module, check: p.check, message: p.message })), refusal: null };
}

const checkDatabase = (root: string) => async (database: string): Promise<DatabaseCheckResult> => databaseCheckResult(await inspectProject({ root, runSetup: [], noPlugins: false, db: database }));

const PLANNING = new Set(["prepare", "bundle", "deploy", "verify", "resume"]);

/**
 * `kestrel update`: the update assistant of the installed kestrel-ops. `--help` lists the seven commands an operator
 * runs. `prepare`, `bundle`, `deploy`, `verify` and `resume` hand the facts the project's host plugin contributes (its
 * readiness path, secret variable names, migration switches, export checks, local start variables, the ids of its
 * content migrations) to kestrel-ops, so a run continued on this machine plans with the same facts as the bundle;
 * `status`, `accept`, `rollback`, `abort` and `cleanup` load no host plugin, so a broken one never blocks the way
 * back. Exit 2 when kestrel-ops is missing or has no update assistant.
 */
export async function run(argv: readonly string[]): Promise<number> {
  const [sub] = argv;
  if (sub === "--help" || sub === "-h" || sub === "help") {
    process.stdout.write(`${COMMAND_USAGE.update}\n`);
    return 0;
  }
  if (sub === undefined || sub === "status") return runOpsCommand("update", argv);
  const root = process.cwd();
  const runUpdate = await projectRunUpdate(root);
  if (runUpdate === null) return runOpsCommand("update", argv);
  if (!PLANNING.has(sub)) return runUpdate(argv, { host: {}, checkDatabase: checkDatabase(root) });
  const facts = await hostFacts(root);
  if (!facts.ok) {
    process.stderr.write(`kestrel update: ${facts.message}\n`);
    return 2;
  }
  return runUpdate(argv, { host: facts.facts, checkDatabase: checkDatabase(root) });
}
