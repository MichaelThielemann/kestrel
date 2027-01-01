import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { boot, silentLogger } from "@michaelthielemann/kestrel";
import type { Authn } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHN } from "@michaelthielemann/kestrel-contracts/authn";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { CLI_DIR, copyProject, MINIMAL, removeDir, runWithInput, tempDir } from "./harness.ts";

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
  const kestrel = await boot({
    config: { ...config, modules: uses, triggers: [], http: null },
    modules,
    pipelines: [],
    root: dir,
    logger: silentLogger,
  });
  try {
    const authn: Authn = kestrel.contracts.get(AUTHN);
    const session = await authn.login({ username, password });
    return session.ok && session.value !== null;
  } finally {
    await kestrel.stop();
  }
}

async function bootProject(dir: string): Promise<void> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const config = await loadConfig(join(dir, "kestrel.config.ts"));
    const kestrel = await boot({
      config: { ...config, http: null },
      modules: await loadModules(dir, config),
      pipelines: await loadPipelines(dir, "pipelines"),
      root: dir,
      logger: silentLogger,
    });
    await kestrel.stop();
  } finally {
    process.chdir(previous);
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

  it("leaves a content migration whose event is still to be raised to the next start of the app", async () => {
    const dir = copyProject(MINIMAL, "user-migration");
    try {
      await bootProject(dir);
      const file = join(dir, "data", "kestrel.db");
      const announced = (sql?: string): unknown[] => {
        const db = new DatabaseSync(file);
        if (sql !== undefined) db.exec(sql);
        const rows = db.prepare("SELECT announced FROM content_migrations").all();
        db.close();
        return rows.map((row) => row.announced);
      };
      expect(announced()).toEqual([1]);
      expect(announced("UPDATE content_migrations SET announced = 0")).toEqual([0]);
      const result = await runWithInput(["user", "set-password", "admin"], "Another-Password-22\n", dir);
      expect(result.code, result.stderr).toBe(0);
      expect(announced()).toEqual([0]);
      await bootProject(dir);
      expect(announced()).toEqual([1]);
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
      const server = await boot({
        config: { ...config, modules: config.modules.filter((m) => wanted.includes(m.use)), triggers: [], http: null },
        modules,
        pipelines: [],
        root: dir,
        logger: silentLogger,
      });
      try {
        const result = await runWithInput(["user", "set-password", "admin"], "Held-Lock-Password-1\n", dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("is in use by another process");
        expect(result.stderr).toContain("Stop that process");
        expect(result.stderr).toContain("The account is unchanged");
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

  it("names the real cause when the lock cannot be taken, and claims no running server", async () => {
    const dir = copyProject(MINIMAL, "user-unlockable");
    try {
      mkdirSync(join(dir, "data", "kestrel.db.instance-lock"), { recursive: true });
      const result = await runWithInput(["user", "set-password", "admin"], "Some-Lock-Password-1\n", dir);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("kestrel.db.instance-lock cannot be opened");
      expect(result.stderr).toContain("The account is unchanged");
      expect(result.stderr).not.toContain("running server");
      expect(result.stderr).not.toContain("stop the server");
    } finally {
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

describe("kestrel user in a project whose configuration recovers an account", { timeout: 120_000 }, () => {
  const STORE = "@michaelthielemann/kestrel-persistence-sqlite";
  const project = (roles: string[]): string => {
    const dir = tempDir("user-recovery");
    symlinkSync(join(CLI_DIR, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const modules = [
      { use: STORE, config: { file: "./data/kestrel.db" } },
      {
        use: "@michaelthielemann/kestrel-authn-multi",
        config: {
          minPasswordLength: 8,
          bootstrap: { username: "admin", passwordHash: hashPassword("The-First-Password-1"), roles: ["admin"] },
          recovery: { username: "admin", passwordHash: hashPassword("The-Recovery-Password-1"), roles },
        },
      },
      {
        use: "@michaelthielemann/kestrel-authz-roles",
        config: {
          roles: { admin: ["*"], editor: ["pages.*"] },
          publicWrites: ["login"],
          anonymousFields: { pages: ["id"] },
        },
      },
    ];
    writeFileSync(
      join(dir, "kestrel.config.ts"),
      `export default { modules: ${JSON.stringify(modules)}, triggers: [], http: null };\n`,
    );
    return dir;
  };
  const rolesIn = async (dir: string): Promise<unknown> => {
    const config = await loadConfig(join(dir, "kestrel.config.ts"));
    const modules = await loadModules(dir, config);
    const kestrel = await boot({
      config: {
        modules: [{ use: STORE, config: { file: join(dir, "data", "kestrel.db") } }],
        triggers: [],
        http: null,
      },
      modules,
      pipelines: [],
      root: dir,
      logger: silentLogger,
    });
    try {
      const db = kestrel.contracts.get(PERSISTENCE);
      await db.ensureCollection("authn_users", { username: "string", roles: "json" });
      const users = await db.findMany("authn_users", {});
      return users.ok ? users.value.items.map(({ username, roles }) => [username, roles]) : users.error;
    } finally {
      await kestrel.stop();
    }
  };

  it("sets the password and leaves the roles alone when the configuration misspells them", async () => {
    const dir = project(["admni"]);
    const result = await runWithInput(["user", "set-password", "admin"], "Set-By-The-Command-1\n", dir);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(await rolesIn(dir)).toEqual([["admin", ["admin"]]]);
  });
});
