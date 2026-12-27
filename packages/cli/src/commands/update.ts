import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostFacts, type HostFacts } from "../hostFacts.ts";
import { OPS_PACKAGE, runOpsCommand } from "../ops.ts";
import { COMMAND_USAGE } from "../usage.ts";

type ContentReview = (database: string) => Promise<Array<{ message: string; hint: string }>>;

type UpdateRunner = (
  argv: readonly string[],
  options: { host: HostFacts; reviewContent?: ContentReview },
) => Promise<number>;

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

const PLANNING = new Set(["prepare", "bundle", "deploy", "verify", "resume"]);

/**
 * `kestrel update`: the update assistant of the installed kestrel-ops. `--help` lists the seven commands an operator
 * runs. `prepare`, `bundle`, `deploy`, `verify` and `resume` hand the facts the project's host plugin contributes (its
 * readiness path, secret variable names, migration switches, export checks, local start variables, the ids of its
 * content migrations, the areas of the blob store) to kestrel-ops, so a run continued on this machine plans with the same facts as the bundle;
 * `prepare` also gets a count of the stored content the project no longer declares, which it prints.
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
  if (!PLANNING.has(sub)) return runUpdate(argv, { host: {} });
  const facts = await hostFacts(root);
  if (!facts.ok) {
    process.stderr.write(`kestrel update: ${facts.message}\n`);
    return 2;
  }
  const reviewContent: ContentReview = async (database) => {
    const { undeclaredContentIn } = await import("@michaelthielemann/kestrel-upgrade/undeclared");
    return (await undeclaredContentIn(root, facts.plugin, database)).map(({ severity, message, suggestion }) => ({
      message,
      hint: suggestion,
      ...(severity === "info" ? { isNote: true } : {}),
    }));
  };
  return runUpdate(argv, { host: facts.facts, ...(sub === "prepare" ? { reviewContent } : {}) });
}
