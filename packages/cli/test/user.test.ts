import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, silentLogger } from "@michaelthielemann/kestrel";
import type { Authn } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHN } from "@michaelthielemann/kestrel-contracts/authn";
import { loadConfig, loadModules } from "@michaelthielemann/kestrel/load";
import { CLI, copyProject, MINIMAL, removeDir, type RunResult } from "./harness.ts";

function runWithInput(args: readonly string[], input: string, cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function loginAs(dir: string, username: string, password: string): Promise<boolean> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await loginInCwd(dir, username, password);
  } finally {
    process.chdir(previous);
  }
}

async function loginInCwd(dir: string, username: string, password: string): Promise<boolean> {
  const config = await loadConfig(join(dir, "kestrel.config.ts"));
  const modules = await loadModules(dir, config);
  const wanted = ["@michaelthielemann/kestrel-persistence-sqlite", "@michaelthielemann/kestrel-authn-multi"];
  const uses = config.modules.filter((m) => wanted.includes(m.use));
  const kestrel = await boot({ config: { ...config, modules: uses, triggers: [], http: null }, modules: modules.filter((_, i) => wanted.includes(config.modules[i]?.use ?? "")), pipelines: [], root: dir, logger: silentLogger });
  try {
    const authn: Authn = kestrel.contracts.get(AUTHN);
    const session = await authn.login({ username, password });
    return session.ok && session.value !== null;
  } finally {
    await kestrel.stop();
  }
}

describe("kestrel user set-password", { timeout: 120_000 }, () => {
  it("sets the password of an account from standard input and leaves it out of every output", async () => {
    const dir = copyProject(MINIMAL, "user-set");
    try {
      const password = "Correct-Horse-Battery-1";
      const result = await runWithInput(["user", "set-password", "admin"], `${password}\n`, dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('password set for "admin"');
      expect(result.stdout + result.stderr).not.toContain(password);
      expect(await loginAs(dir, "admin", password)).toBe(true);
      expect(await loginAs(dir, "admin", "not-the-password-1")).toBe(false);
    } finally {
      removeDir(dir);
    }
  });

  it("matches the name without regard to case", async () => {
    const dir = copyProject(MINIMAL, "user-case");
    try {
      const result = await runWithInput(["user", "set-password", "ADMIN"], "Another-Password-22\n", dir);
      expect(result.code).toBe(0);
      expect(await loginAs(dir, "admin", "Another-Password-22")).toBe(true);
    } finally {
      removeDir(dir);
    }
  });

  it("refuses a password shorter than the module's minimum and changes nothing", async () => {
    const dir = copyProject(MINIMAL, "user-short");
    try {
      const result = await runWithInput(["user", "set-password", "admin"], "short\n", dir);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("at least 8 characters");
      expect(result.stderr).not.toContain("short\n");
    } finally {
      removeDir(dir);
    }
  });

  it("names an unknown account and an unknown subcommand without touching anything", async () => {
    const dir = copyProject(MINIMAL, "user-unknown");
    try {
      const missing = await runWithInput(["user", "set-password", "nobody"], "Some-Password-123\n", dir);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('no account named "nobody"');
      const unknown = await runWithInput(["user", "delete", "admin"], "", dir);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('unknown subcommand "delete"');
    } finally {
      removeDir(dir);
    }
  });

  it("is refused while a running server holds the database, and says so", async () => {
    const dir = copyProject(MINIMAL, "user-locked");
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const config = await loadConfig(join(dir, "kestrel.config.ts"));
      const modules = await loadModules(dir, config);
      const wanted = ["@michaelthielemann/kestrel-persistence-sqlite", "@michaelthielemann/kestrel-authn-multi"];
      const server = await boot({ config: { ...config, modules: config.modules.filter((m) => wanted.includes(m.use)), triggers: [], http: null }, modules: modules.filter((_, i) => wanted.includes(config.modules[i]?.use ?? "")), pipelines: [], root: dir, logger: silentLogger });
      try {
        const result = await runWithInput(["user", "set-password", "admin"], "Held-Lock-Password-1\n", dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("running server");
        expect(result.stderr).toContain("stop the server");
        expect(result.stdout + result.stderr).not.toContain("Held-Lock-Password-1");
      } finally {
        await server.stop();
      }
      const after = await runWithInput(["user", "set-password", "admin"], "Free-Lock-Password-1\n", dir);
      expect(after.code).toBe(0);
    } finally {
      process.chdir(previous);
      removeDir(dir);
    }
  });

  it("refuses an empty password", async () => {
    const dir = copyProject(MINIMAL, "user-empty");
    try {
      const result = await runWithInput(["user", "set-password", "admin"], "\n", dir);
      expect(result.code).toBe(1);
    } finally {
      removeDir(dir);
    }
  });
});
