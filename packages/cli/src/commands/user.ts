import { resolve } from "node:path";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import type { ModuleDefinition } from "@michaelthielemann/kestrel";
import { parseStrict } from "../args.ts";
import { readPassword } from "../password.ts";
import { importProjectCore, type ProjectCore } from "../projectCore.ts";
import { COMMAND_USAGE } from "../usage.ts";

const AUTHN_CONTRACT = "authn@1";

interface UserAdmin {
  readonly identifier: "username" | "email";
  listUsers(): Promise<UserResult<{ id: string; username: string }[]>>;
  setPassword(id: string, password: string): Promise<UserResult<void>>;
}

type UserResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };

function isUserAdmin(value: unknown): value is UserAdmin {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "listUsers") === "function" && typeof Reflect.get(value, "setPassword") === "function" && typeof Reflect.get(value, "identifier") === "string";
}

function fail(message: string): number {
  process.stderr.write(`kestrel user: ${message}\n\n${COMMAND_USAGE.user ?? ""}\n`);
  return 2;
}

interface ListedModule {
  readonly use: string;
  readonly module: ModuleDefinition;
}

/** The `use` of every module that provides the user module's contract, and of every module those need, in config order. */
export function moduleClosure(listed: readonly ListedModule[], contract: string): string[] {
  const wanted = new Set<string>();
  const visit = (name: string): void => {
    for (const { use, module } of listed) {
      if (wanted.has(use) || !module.provides.some((c) => c.name === name)) continue;
      wanted.add(use);
      for (const required of module.requires) visit(required.name);
    }
  };
  visit(contract);
  return listed.map((entry) => entry.use).filter((use) => wanted.has(use));
}

function authnContract(modules: Readonly<Record<string, ModuleDefinition>>, uses: readonly string[]): Contract<unknown> | undefined {
  for (const use of uses) {
    const found = modules[use]?.provides.find((c) => c.name === AUTHN_CONTRACT);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function bootUsers(core: ProjectCore, root: string): Promise<{ users: UserAdmin; stop: () => Promise<unknown> } | { message: string }> {
  const config = await core.loadConfig(resolve(root, "kestrel.config.ts"));
  const modules = await core.loadModules(root, config);
  const listed = config.modules.flatMap((entry) => {
    const module = modules[entry.use];
    return module === undefined ? [] : [{ use: entry.use, module }];
  });
  const uses = moduleClosure(listed, AUTHN_CONTRACT);
  const contract = authnContract(modules, uses);
  if (contract === undefined) return { message: `no module of this project provides ${AUTHN_CONTRACT}` };
  const subset: KestrelConfigInput = { ...config, modules: config.modules.filter((entry) => uses.includes(entry.use)), triggers: [], http: null };
  const kestrel = await core.boot({ config: subset, modules, pipelines: [], logger: core.silentLogger, root });
  const users = kestrel.contracts.get(contract);
  if (!isUserAdmin(users)) {
    await kestrel.stop();
    return { message: `the module that provides ${AUTHN_CONTRACT} does not manage users (it has no listUsers and setPassword); only authn-multi does` };
  }
  return { users, stop: () => kestrel.stop() };
}

/**
 * `kestrel user set-password <name>`: sets a new password for an account in the stored users of the project in
 * the current directory (or `--root`) and ends the account's sessions. Boots only the user module and the
 * modules it needs, without triggers; never prints or logs the password. A database file that a running
 * server holds is refused by the module's instance lock; the command never bypasses it.
 */
export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseStrict(argv, { root: "string" }, 2);
  if (!parsed.ok) return fail(parsed.error);
  const [subcommand, name] = parsed.args.positionals;
  if (subcommand !== "set-password") return fail(subcommand === undefined ? "missing subcommand" : `unknown subcommand "${subcommand}"`);
  if (name === undefined || name === "") return fail("missing the account's name");
  const root = resolve(parsed.args.strings.get("root") ?? ".");
  const resolved = await importProjectCore(root);
  if (!resolved.ok) {
    process.stderr.write(`kestrel user: ${resolved.message}\n`);
    return 2;
  }
  let password: string | undefined;
  try {
    password = await readPassword(process.stdin, process.stderr);
  } catch {
    process.stderr.write("kestrel user: cancelled\n");
    return 1;
  }
  if (password === undefined) {
    process.stderr.write("kestrel user: the two entries differ; nothing changed\n");
    return 1;
  }
  const previous = process.cwd();
  process.chdir(root);
  try {
    const booted = await bootUsers(resolved.core, root);
    if ("message" in booted) {
      process.stderr.write(`kestrel user: ${booted.message}\n`);
      return 2;
    }
    try {
      const listed = await booted.users.listUsers();
      if (!listed.ok) {
        process.stderr.write(`kestrel user: could not read the accounts: ${listed.error.message}\n`);
        return 1;
      }
      const folded = listed.value.filter((u) => u.username.normalize("NFC").toLowerCase() === name.normalize("NFC").trim().toLowerCase());
      const user = listed.value.find((u) => u.username === name) ?? (folded.length === 1 ? folded[0] : undefined);
      if (user === undefined) {
        process.stderr.write(`kestrel user: no account named "${name}"; accounts are matched on their ${booted.users.identifier}\n`);
        return 1;
      }
      const set = await booted.users.setPassword(user.id, password);
      if (!set.ok) {
        process.stderr.write(`kestrel user: the password was not changed: ${set.error.message}\n`);
        return 1;
      }
      process.stdout.write(`password set for "${name}"; its sessions are ended\n`);
      return 0;
    } finally {
      await booted.stop();
    }
  } catch (err) {
    const message = err instanceof resolved.core.KestrelBootError
      ? err.code === "instance-locked"
        ? `${err.reason}; a running server holds this database, so stop the server and run the command again (the lock is never bypassed)`
        : `boot failed in ${err.module}: ${err.reason}`
      : err instanceof Error ? err.message : String(err);
    process.stderr.write(`kestrel user: ${message}\n`);
    return 1;
  } finally {
    process.chdir(previous);
  }
}
