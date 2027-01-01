import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type RunResult } from "@michaelthielemann/kestrel";
import { AUTHN, type Authn } from "@michaelthielemann/kestrel-contracts/authn";
import { loadConfig, loadModules } from "@michaelthielemann/kestrel/load";
import { base32Decode, totp } from "@michaelthielemann/kestrel-mfa-totp/impl";
import { CLI_DIR, copyProject, MINIMAL, removeDir, runWithInput, tempDir } from "./harness.ts";

const PASSWORD = "Correct-Horse-Battery-1";

const WITHOUT_END_SESSIONS = `import multi from "@michaelthielemann/kestrel-authn-multi";
export default {
  ...multi,
  name: "authn/custom",
  async setup(config, deps) {
    const { endSessions, ...rest } = await multi.setup(config, deps);
    return rest;
  },
  steps: undefined,
  describe: undefined,
  attach: undefined,
};
`;

const SIGNS_IN_MEANWHILE = `import multi from "@michaelthielemann/kestrel-authn-multi";
export default {
  ...multi,
  async setup(config, deps) {
    const authn = await multi.setup(config, deps);
    let signedIn = false;
    return {
      ...authn,
      async endSessions(id) {
        const ended = await authn.endSessions(id);
        if (!signedIn) signedIn = (await authn.login({ username: "admin", password: "${PASSWORD}" })).value !== null;
        return ended;
      },
    };
  },
};
`;

function project(
  label: string,
  mfa: { requireEnrollmentCode?: boolean } = {},
  options: { mfaDefaults?: Record<string, unknown>; authn?: string } = {},
): string {
  const dir = tempDir(label);
  symlinkSync(join(CLI_DIR, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "authn.js"), WITHOUT_END_SESSIONS);
  writeFileSync(join(dir, "meanwhile.js"), SIGNS_IN_MEANWHILE);
  const modules = [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    {
      use: options.authn ?? "@michaelthielemann/kestrel-authn-multi",
      config: {
        identifier: "username",
        minPasswordLength: 8,
        sessionTtlSeconds: 3600,
        bootstrap: {
          username: "admin",
          passwordHash:
            "scrypt$154f59bdfe2d034df7e9e4656a660413$5da171463df807a5e548951ba97f43f10af3b1992559e028c24fce6a65fe3664e410689a9ae565b1ff6b48d22c25a8d3652f06389dcbffd2d406b116148739fd",
          roles: ["admin"],
        },
      },
    },
    {
      use: "@michaelthielemann/kestrel-mfa-totp",
      config: { secretKey: "ab".repeat(32), ...mfa },
      ...(options.mfaDefaults === undefined ? {} : { defaults: { from: "host", values: options.mfaDefaults } }),
    },
  ];
  writeFileSync(
    join(dir, "kestrel.config.ts"),
    `export default { modules: ${JSON.stringify(modules)}, triggers: [], http: null };\n`,
  );
  return dir;
}

async function withServer<T>(dir: string, work: (server: Kestrel) => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const config = await loadConfig(join(dir, "kestrel.config.ts"));
    const modules = await loadModules(dir, config);
    const pipelines = [
      { name: "login", steps: ["authn.login", "mfa.check"] },
      { name: "setup", steps: ["mfa.startSetup"] },
    ];
    const server = await boot({ config, modules, pipelines, root: dir, logger: silentLogger });
    try {
      return await work(server);
    } finally {
      await server.stop();
    }
  } finally {
    process.chdir(previous);
  }
}

const trigger = { kind: "cron", name: "test" } as const;

function login(server: Kestrel, code?: string): Promise<RunResult> {
  return server.run("login", {
    trigger,
    body: { username: "admin", password: PASSWORD, ...(code === undefined ? {} : { code }) },
  });
}

function startSetup(server: Kestrel, enrollmentCode?: string): Promise<RunResult> {
  return server.run("setup", {
    trigger,
    body: { username: "admin", password: PASSWORD, ...(enrollmentCode === undefined ? {} : { enrollmentCode }) },
  });
}

function codeFor(setup: RunResult): string {
  const secret: unknown =
    typeof setup.result === "object" && setup.result !== null ? Reflect.get(setup.result, "secret") : undefined;
  if (typeof secret !== "string") throw new Error(`no secret, status ${setup.status}`);
  return totp(base32Decode(secret), Math.floor(Date.now() / 30_000));
}

async function enrolled(dir: string): Promise<string> {
  expect((await runWithInput(["user", "set-password", "admin"], `${PASSWORD}\n`, dir)).code).toBe(0);
  return withServer(dir, async (server) => {
    expect((await login(server, codeFor(await startSetup(server)))).status).toBe(200);
    return openSession(server);
  });
}

async function openSession(server: Kestrel): Promise<string> {
  const authn: Authn = server.contracts.get(AUTHN);
  const session = await authn.login({ username: "admin", password: PASSWORD });
  if (!session.ok || session.value === null) throw new Error("no session");
  return session.value.token;
}

async function sessionLives(server: Kestrel, token: string): Promise<boolean> {
  const authn: Authn = server.contracts.get(AUTHN);
  const identity = await authn.resolve(token);
  return identity.ok && identity.value !== null;
}

const reset = (dir: string, name = "admin") => runWithInput(["user", "reset-mfa", name], "", dir);

describe("kestrel user reset-mfa", { timeout: 120_000 }, () => {
  it("removes the second factor and ends the sessions, so the password alone sets up a new one", async () => {
    const dir = project("mfa-reset");
    try {
      const token = await enrolled(dir);
      const result = await reset(dir);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('removed the second factor of "admin"');
      expect(result.stdout).toContain("sessions are ended");
      expect(result.stdout).toContain("anyone who knows the password");
      expect(result.stdout).not.toContain("enrollment code:");
      await withServer(dir, async (server) => {
        expect(await sessionLives(server, token)).toBe(false);
        expect((await login(server)).code).toBe("SECOND_FACTOR_SETUP_REQUIRED");
        expect((await login(server, codeFor(await startSetup(server)))).status).toBe(200);
      });
    } finally {
      removeDir(dir);
    }
  });

  it("issues the enrollment code a new setup needs when the project requires one, on standard output only", async () => {
    const dir = project("mfa-code", { requireEnrollmentCode: true });
    try {
      const token = await enrolled(dir);
      const result = await reset(dir);
      expect(result.code).toBe(0);
      const code = /^enrollment code: (\S+)$/m.exec(result.stdout)?.[1];
      if (code === undefined) throw new Error("no enrollment code printed");
      expect(result.stderr).not.toContain(code);
      await withServer(dir, async (server) => {
        expect(await sessionLives(server, token)).toBe(false);
        expect((await startSetup(server)).code).toBe("ENROLLMENT_CODE_REQUIRED");
        expect((await login(server, codeFor(await startSetup(server, code)))).status).toBe(200);
      });
    } finally {
      removeDir(dir);
    }
  });

  it("says that an account has no second factor and leaves its sessions alone", async () => {
    const dir = project("mfa-none");
    try {
      expect((await runWithInput(["user", "set-password", "admin"], `${PASSWORD}\n`, dir)).code).toBe(0);
      const token = await withServer(dir, openSession);
      const result = await reset(dir);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain('"admin" has no second factor; nothing changed');
      expect(await withServer(dir, (server) => sessionLives(server, token))).toBe(true);
    } finally {
      removeDir(dir);
    }
  });

  it("issues a first enrollment code for an account without a factor when the project requires one", async () => {
    const dir = project("mfa-first", { requireEnrollmentCode: true });
    try {
      const result = await reset(dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('"admin" had no second factor');
      expect(result.stdout).toMatch(/^enrollment code: \S+$/m);
    } finally {
      removeDir(dir);
    }
  });

  it("honors requireEnrollmentCode when it comes from the entry's defaults", async () => {
    const dir = project("mfa-defaults", {}, { mfaDefaults: { requireEnrollmentCode: true } });
    try {
      const result = await reset(dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^enrollment code: \S+$/m);
      expect(result.stdout).not.toContain("password alone");
    } finally {
      removeDir(dir);
    }
  });

  it("does not call a setup that was never confirmed a second factor", async () => {
    const dir = project("mfa-pending");
    try {
      expect((await runWithInput(["user", "set-password", "admin"], `${PASSWORD}\n`, dir)).code).toBe(0);
      await withServer(dir, (server) => startSetup(server));
      const result = await reset(dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('"admin" had no confirmed second factor; the pending setup is discarded');
      expect(result.stdout).not.toContain("removed the second factor");
    } finally {
      removeDir(dir);
    }
  });

  it("asks for endSessions only where the second factor is reset", async () => {
    const dir = project("mfa-custom-authn", {}, { authn: "./authn.js" });
    try {
      const password = await runWithInput(["user", "set-password", "admin"], `${PASSWORD}\n`, dir);
      expect(password.stderr).toBe("");
      expect(password.code).toBe(0);
      const result = await reset(dir);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("endSessions");
      expect(result.stderr).toContain("nothing changed");
    } finally {
      removeDir(dir);
    }
  });

  for (const requireEnrollmentCode of [false, true]) {
    it(`leaves no session of a sign-in that falls between ending the sessions and removing the factor, ${requireEnrollmentCode ? "with" : "without"} an enrollment code`, async () => {
      const dir = project("mfa-meanwhile", { requireEnrollmentCode }, { authn: "./meanwhile.js" });
      try {
        await enrolled(dir);
        const result = await reset(dir);
        expect(result.stderr).toBe("");
        expect(result.code).toBe(0);
        expect(result.stdout.includes("enrollment code: ")).toBe(requireEnrollmentCode);
        const db = new DatabaseSync(join(dir, "data", "kestrel.db"));
        expect(db.prepare("select count(*) as open from authn_sessions").get()).toEqual({ open: 0 });
        db.close();
      } finally {
        removeDir(dir);
      }
    });
  }

  it("keeps the factor when the enrollment code cannot be stored, and says so", async () => {
    const dir = project("mfa-half", { requireEnrollmentCode: true });
    try {
      await enrolled(dir);
      const db = new DatabaseSync(join(dir, "data", "kestrel.db"));
      db.exec("create trigger refuse before update on mfa_factors begin select raise(abort, 'no room'); end");
      db.close();
      const result = await reset(dir);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("the reset did not finish");
      expect(result.stderr).toContain("no room");
      const after = new DatabaseSync(join(dir, "data", "kestrel.db"));
      expect(after.prepare("select confirmed, enrollment from mfa_factors").all()).toEqual([
        { confirmed: 1, enrollment: null },
      ]);
      after.close();
    } finally {
      removeDir(dir);
    }
  });

  it("names an unknown account and a missing name", async () => {
    const dir = project("mfa-unknown");
    try {
      const unknown = await reset(dir, "nobody");
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('no account named "nobody"');
      const unnamed = await runWithInput(["user", "reset-mfa"], "", dir);
      expect(unnamed.code).toBe(2);
      expect(unnamed.stderr).toContain("missing the account's name");
    } finally {
      removeDir(dir);
    }
  });

  it("says that a project without the second-factor module has nothing to reset", async () => {
    const dir = copyProject(MINIMAL, "mfa-absent");
    try {
      const result = await reset(dir);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("this project has no second-factor module");
    } finally {
      removeDir(dir);
    }
  });

  it("is refused while a running server holds the database", async () => {
    const dir = project("mfa-locked");
    try {
      const token = await enrolled(dir);
      await withServer(dir, async (server) => {
        const result = await reset(dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("is in use by another process");
        expect(result.stdout).toBe("");
        expect(await sessionLives(server, token)).toBe(true);
      });
    } finally {
      removeDir(dir);
    }
  });
});
