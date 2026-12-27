import { resolve } from "node:path";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import {
  effectiveModuleConfig,
  type Kestrel,
  type ModuleDefinition,
  type PipelineDefinition,
} from "@michaelthielemann/kestrel";
import { parseStrict } from "../args.ts";
import { bootAudited, type AuditedBoot } from "../auditEntry.ts";
import { LATE, WAIT_SECONDS, within } from "../bounded.ts";
import { moduleClosure, type ListedModule } from "../moduleClosure.ts";
import { readPassword } from "../password.ts";
import { importProjectCore, type ProjectCore } from "../projectCore.ts";
import { describedLines, describeThrown, type Described } from "../thrown.ts";
import { COMMAND_USAGE } from "../usage.ts";

type ProjectModules = Awaited<ReturnType<ProjectCore["loadModules"]>>;

const AUTHN_CONTRACT = "authn@1";
const RIGHTS_CONTRACT = "rights@1";
const MFA_MODULE = "mfa/totp";

interface UserAdmin {
  readonly identifier: "username" | "email";
  listUsers(): Promise<UserResult<{ id: string; username: string }[]>>;
  setPassword(id: string, password: string): Promise<UserResult<void>>;
  endSessions?(id: string): Promise<UserResult<void>>;
}

type UserResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };

function isUserAdmin(value: unknown): value is UserAdmin {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "listUsers") === "function" &&
    typeof Reflect.get(value, "setPassword") === "function" &&
    typeof Reflect.get(value, "identifier") === "string"
  );
}

function fail(message: string): number {
  process.stderr.write(`kestrel user: ${message}\n\n${COMMAND_USAGE.user ?? ""}\n`);
  return 2;
}

function authnContract(
  modules: Readonly<Record<string, ModuleDefinition>>,
  uses: readonly string[],
): Contract<unknown> | undefined {
  for (const use of uses) {
    const found = modules[use]?.provides.find((c) => c.name === AUTHN_CONTRACT);
    if (found !== undefined) return found;
  }
  return undefined;
}

type Account = { id: string };
type Refusal = { refused: string; hint?: string | undefined; exit: 1 | 2 };
type Done = { done: string; rest?: string };
type Outcome = Done | Refusal;

interface Action {
  readonly uses: readonly string[];
  readonly pipelines: readonly PipelineDefinition[];
  readonly audit: { readonly event: string; readonly did: string };
  act(booted: AuditedBoot, users: UserAdmin, account: Account, name: string): Promise<Outcome>;
}

type Plan = (config: KestrelConfigInput, listed: readonly ListedModule[]) => Action | Refusal;

function setPassword(password: string): Plan {
  return () => ({
    uses: [],
    pipelines: [],
    audit: { event: "user.passwordSet", did: "password set" },
    async act(_booted, users, account, name) {
      const set = await users.setPassword(account.id, password);
      if (!set.ok) return { refused: `the password was not changed: ${set.error.message}`, exit: 1 };
      return { done: `password set for "${name}"; its sessions are ended` };
    },
  });
}

async function runStep(
  booted: AuditedBoot,
  step: string,
  id?: string,
): Promise<{ result: unknown } | { error: string }> {
  const ran = await booted.kestrel.run(step, {
    trigger: { kind: "cron", name: "kestrel user" },
    ...(id === undefined ? {} : { params: { id } }),
  });
  return ran.status === 200
    ? { result: ran.result }
    : { error: booted.cause(step) ?? ran.error ?? `status ${ran.status}` };
}

const resetMfa: Plan = (config, listed) => {
  const factors = listed.find((entry) => entry.module.name === MFA_MODULE);
  if (factors === undefined)
    return { refused: `this project has no second-factor module (${MFA_MODULE}); there is nothing to reset`, exit: 2 };
  const entry = config.modules.find((candidate) => candidate.use === factors.use);
  const effective = entry === undefined ? undefined : effectiveModuleConfig(entry);
  const needsCode =
    typeof effective === "object" && effective !== null && Reflect.get(effective, "requireEnrollmentCode") === true;
  return {
    uses: [factors.use, ...factors.module.requires.flatMap((contract) => moduleClosure(listed, contract.name))],
    pipelines: ["mfa.listFactorStates", "mfa.reset", "mfa.forget"].map((step) => ({ name: step, steps: [step] })),
    audit: { event: "user.secondFactorReset", did: "second factor reset" },
    async act(booted, users, account, name) {
      if (typeof users.endSessions !== "function")
        return {
          refused: `nothing changed: the module that provides ${AUTHN_CONTRACT} cannot end sessions (it has no endSessions)`,
          exit: 2,
        };
      const states = await runStep(booted, "mfa.listFactorStates");
      if ("error" in states) return { refused: `could not read the second factors: ${states.error}`, exit: 1 };
      const state: unknown =
        typeof states.result === "object" && states.result !== null
          ? Reflect.get(states.result, account.id)
          : undefined;
      const hasFactor = state === "confirmed" || state === "pending";
      if (!hasFactor && !needsCode) return { refused: `"${name}" has no second factor; nothing changed`, exit: 1 };
      const ended = await users.endSessions(account.id);
      if (!ended.ok)
        return { refused: `nothing changed, the sessions could not be ended: ${ended.error.message}`, exit: 1 };
      const removed = await runStep(booted, needsCode ? "mfa.reset" : "mfa.forget", account.id);
      if ("error" in removed)
        return {
          refused: `the sessions the account had are ended, but the reset did not finish: ${removed.error}; run the command again`,
          exit: 1,
        };
      const late = needsCode ? ended : await users.endSessions(account.id);
      if (!late.ok)
        return {
          refused: `the second factor is removed, but a session opened with it in the meantime may still be open: ${late.error.message}; "kestrel user set-password" ends it`,
          exit: 1,
        };
      const before =
        state === "pending"
          ? `"${name}" had no confirmed second factor; the pending setup is discarded`
          : `"${name}" had no second factor`;
      const what = `${state === "confirmed" ? `removed the second factor of "${name}"` : before}; its sessions are ended`;
      if (!needsCode) {
        return {
          done: what,
          rest: `The account can set up a new factor with its password alone. Until it has, anyone who knows the password can do so in its place; if the password may be known, set a new one with "kestrel user set-password".`,
        };
      }
      const code: unknown =
        typeof removed.result === "object" && removed.result !== null
          ? Reflect.get(removed.result, "enrollmentCode")
          : undefined;
      if (typeof code !== "string")
        return {
          refused: "the second factor was reset, but no enrollment code came back; run the command again",
          exit: 1,
        };
      return {
        done: what,
        rest: `enrollment code: ${code}\nHand the code to the account's owner on another channel. Setting up a new factor needs it together with the password, and it is not shown again.`,
      };
    },
  };
};

type Exit = { code: number; stuck: boolean };

async function announce(outcome: Done, booted: AuditedBoot, audit: Action["audit"], accountId: string): Promise<Exit> {
  process.stdout.write(`${outcome.done}\n${outcome.rest === undefined ? "" : `${outcome.rest}\n`}`);
  let reason = booted.unavailable;
  if (booted.record !== undefined) {
    const written = await within(booted.record(audit.event, accountId).catch((err: unknown) => String(err)));
    if (written === LATE) {
      process.stderr.write(
        `kestrel user: ${audit.did}, but the audit entry was not confirmed within ${WAIT_SECONDS} s; it may still have been written\n`,
      );
      return { code: 0, stuck: true };
    }
    reason = written;
  }
  if (reason !== undefined)
    process.stderr.write(`kestrel user: ${audit.did}, but no audit entry was written: ${reason}\n`);
  else if (booted.record !== undefined) process.stdout.write("recorded in the audit log\n");
  return { code: 0, stuck: false };
}

async function shutDown(kestrel: Kestrel, tearing: ReadonlySet<string>): Promise<boolean> {
  if ((await within(kestrel.stop({ timeoutMs: 1000 }))) !== LATE) return true;
  const hanging = tearing.size === 0 ? "a pipeline run" : [...tearing].join(", ");
  process.stderr.write(
    `kestrel user: ${hanging} did not shut down within ${WAIT_SECONDS} s; the command ends without waiting for it\n`,
  );
  return false;
}

function watchTeardown(modules: ProjectModules, tearing: Set<string>): ProjectModules {
  const watched = (module: ModuleDefinition): ModuleDefinition => {
    if (module.teardown === undefined) return module;
    return {
      ...module,
      async teardown(...args: Parameters<NonNullable<ModuleDefinition["teardown"]>>) {
        tearing.add(module.name);
        try {
          await module.teardown?.(...args);
        } finally {
          tearing.delete(module.name);
        }
      },
    };
  };
  return Object.fromEntries(Object.entries(modules).map(([use, module]) => [use, watched(module)]));
}

function withoutAttach(modules: ProjectModules, uses: ReadonlySet<string>): ProjectModules {
  return Object.fromEntries(
    Object.entries(modules).map(([use, module]): [string, ModuleDefinition] => [
      use,
      uses.has(use) ? { ...module, attach: () => undefined } : module,
    ]),
  );
}

async function onAccount(core: ProjectCore, root: string, name: string, plan: Plan): Promise<Exit> {
  const config = await core.loadConfig(resolve(root, "kestrel.config.ts"));
  const tearing = new Set<string>();
  const modules = watchTeardown(await core.loadModules(root, config), tearing);
  const listed = config.modules.flatMap((entry) => {
    const module = modules[entry.use];
    return module === undefined ? [] : [{ use: entry.use, module }];
  });
  const authn = moduleClosure(listed, AUTHN_CONTRACT);
  const rights = moduleClosure(listed, RIGHTS_CONTRACT).filter((use) => !authn.includes(use));
  const contract = authnContract(modules, authn);
  if (contract === undefined)
    return { code: report({ refused: `no module of this project provides ${AUTHN_CONTRACT}`, exit: 2 }), stuck: false };
  const action = plan(config, listed);
  if ("refused" in action) return { code: report(action), stuck: false };
  const booted = await bootAudited(
    core,
    root,
    config,
    withoutAttach(modules, new Set(rights)),
    listed,
    new Set([...authn, ...rights, ...action.uses]),
    action.pipelines,
  );
  const changed = await changeAccount(booted, contract, action, name).then(
    (exit) => ({ exit }),
    (error: unknown) => ({ error }),
  );
  const stopped = await shutDown(booted.kestrel, tearing);
  if ("error" in changed) throw changed.error;
  return { code: changed.exit.code, stuck: changed.exit.stuck || !stopped || booted.stuck === true };
}

async function changeAccount(
  booted: AuditedBoot,
  contract: Contract<unknown>,
  action: Action,
  name: string,
): Promise<Exit> {
  const refuse = (refusal: Refusal): Exit => ({ code: report(refusal), stuck: false });
  const users = booted.kestrel.contracts.get(contract);
  if (!isUserAdmin(users))
    return refuse({
      refused: `the module that provides ${AUTHN_CONTRACT} does not manage users (it has no listUsers and setPassword); only authn-multi does`,
      exit: 2,
    });
  const listedUsers = await users.listUsers();
  if (!listedUsers.ok) return refuse({ refused: `could not read the accounts: ${listedUsers.error.message}`, exit: 1 });
  const folded = listedUsers.value.filter(
    (u) => u.username.normalize("NFC").toLowerCase() === name.normalize("NFC").trim().toLowerCase(),
  );
  const account = listedUsers.value.find((u) => u.username === name) ?? (folded.length === 1 ? folded[0] : undefined);
  if (account === undefined)
    return refuse({
      refused: `no account named "${name}"; accounts are matched on their ${users.identifier}`,
      exit: 1,
    });
  const outcome = await action.act(booted, users, account, name);
  if ("refused" in outcome) return refuse(outcome);
  return announce(outcome, booted, action.audit, account.id);
}

function endProcess(code: number): void {
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}

async function askPassword(): Promise<string | { refused: string; exit: 1 }> {
  try {
    const password = await readPassword(process.stdin, process.stderr);
    return password ?? { refused: "the two entries differ; nothing changed", exit: 1 };
  } catch {
    return { refused: "the password prompt was cancelled; nothing changed", exit: 1 };
  }
}

function failureOf(core: ProjectCore, subcommand: string, err: unknown): Pick<Refusal, "refused" | "hint"> {
  if (err instanceof core.KestrelBootError) {
    if (err.code !== "instance-locked")
      return { refused: `boot failed in ${err.module}: ${err.reason}; the account is unchanged` };
    return {
      refused: `${err.reason}; a running server holds this database, and the lock is never bypassed, so nothing changed`,
      hint: "stop the server, then run the command again",
    };
  }
  const { message, hint } = describeThrown(subcommand, err);
  return { refused: message, hint };
}

function report(refusal: Refusal): number {
  const described: Described = { message: refusal.refused, hint: refusal.hint };
  process.stderr.write(`kestrel user: ${describedLines(described)}`);
  return refusal.exit;
}

/**
 * `kestrel user set-password <name>` sets a new password for an account in the stored users of the project in the
 * current directory (or `--root`); `kestrel user reset-mfa <name>` removes its second factor and, when
 * `mfa/totp` has `requireEnrollmentCode`, prints the enrollment code for the next setup. Both end the account's
 * sessions and boot only the user module, the second-factor module where needed, the audit module and what those
 * require, without triggers; with an audit module the change is recorded, and a failing entry only warns; a password is never printed or logged. A database file that a running server holds is refused by the
 * module's instance lock; the command never bypasses it.
 */
export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseStrict(argv, { root: "string" }, 2);
  if (!parsed.ok) return fail(parsed.error);
  const [subcommand, name] = parsed.args.positionals;
  if (subcommand !== "set-password" && subcommand !== "reset-mfa")
    return fail(subcommand === undefined ? "missing subcommand" : `unknown subcommand "${subcommand}"`);
  if (name === undefined || name === "") return fail("missing the account's name");
  const root = resolve(parsed.args.strings.get("root") ?? ".");
  const resolved = await importProjectCore(root);
  if (!resolved.ok) return report({ refused: resolved.message, exit: 2 });
  let plan = resetMfa;
  if (subcommand === "set-password") {
    const password = await askPassword();
    if (typeof password !== "string") return report(password);
    plan = setPassword(password);
  }
  const previous = process.cwd();
  process.chdir(root);
  try {
    const { code, stuck } = await onAccount(resolved.core, root, name, plan);
    if (stuck) endProcess(code);
    return code;
  } catch (err) {
    const code = report({ ...failureOf(resolved.core, subcommand, err), exit: 1 });
    endProcess(code);
    return code;
  } finally {
    process.chdir(previous);
  }
}
