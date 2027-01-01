import { readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, silentLogger } from "@michaelthielemann/kestrel";
import { createAuditPersistence } from "@michaelthielemann/kestrel-audit-persistence/impl";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { loadConfig, loadModules } from "@michaelthielemann/kestrel/load";
import { CLI_DIR, removeDir, runWithInput, tempDir } from "./harness.ts";

const PASSWORD = "Correct-Horse-Battery-1";
const PERSISTENCE_USE = "@michaelthielemann/kestrel-persistence-sqlite";
const AUTHN_USE = "@michaelthielemann/kestrel-authn-multi";
const AUDIT_USE = "@michaelthielemann/kestrel-audit-persistence";

type Entry = { use: string; config: Record<string, unknown> };

const customAudit = (steps: string, members = ""): string => `import { z } from "zod";
export default {
  name: "audit/custom",
  provides: [],
  requires: [],
  configSchema: z.object({}),
  setup: () => ({}),${members}
  steps: () => ({ ${steps} }),
  describe: () => ({ ${steps === "" ? "" : `record: { effect: "write", summary: "Fails", reads: [], writes: [] }`} }),
};
`;

const slowPersistence = (
  delayMs: number,
): string => `import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
export default {
  ...persistence,
  async setup(config, deps) {
    await new Promise((resolve) => setTimeout(resolve, ${delayMs}));
    return persistence.setup(config, deps);
  },
};
`;

const HOLD = "new Promise(() => { setInterval(() => {}, 1000); })";

const secondSetupFails = `import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
let setups = 0;
export default {
  ...persistence,
  setup(config, deps) {
    setups += 1;
    if (setups > 1) throw new Error("the database is gone");
    return persistence.setup(config, deps);
  },
};
`;

const slowMfa = `import mfa from "@michaelthielemann/kestrel-mfa-totp";
export default {
  ...mfa,
  async setup(config, deps) {
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    return mfa.setup(config, deps);
  },
};
`;

function project(
  label: string,
  extra: readonly Entry[],
  persistenceUse = PERSISTENCE_USE,
  mfaUse = "@michaelthielemann/kestrel-mfa-totp",
): string {
  const dir = tempDir(label);
  symlinkSync(join(CLI_DIR, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(dir, "failing-audit.js"),
    customAudit(`record: (ctx) => ctx.fail("TRANSIENT", "the audit store is full")`),
  );
  writeFileSync(join(dir, "other-audit.js"), customAudit(""));
  writeFileSync(
    join(dir, "throwing-audit.js"),
    customAudit(`record: () => { throw new Error("the audit disk is gone"); }`),
  );
  writeFileSync(
    join(dir, "silent-audit.js"),
    customAudit(`record: () => new Promise(() => { setInterval(() => {}, 1000); })`),
  );
  writeFileSync(
    join(dir, "stuck-audit.js"),
    customAudit(`record: (ctx) => ({ ok: true, value: ctx })`, `\n  teardown: () => new Promise(() => {}),`),
  );
  writeFileSync(join(dir, "slow-persistence.js"), slowPersistence(11_000));
  writeFileSync(
    join(dir, "hanging-audit.js"),
    customAudit(
      `record: (ctx) => ({ ok: true, value: ctx })`,
      `\n  setup: () => new Promise(() => { setInterval(() => {}, 1000); }),`,
    ),
  );
  writeFileSync(join(dir, "once-persistence.js"), secondSetupFails);
  writeFileSync(join(dir, "slow-mfa.js"), slowMfa);
  writeFileSync(
    join(dir, "stuck-failing-audit.js"),
    customAudit(
      `record: (ctx) => ({ ok: true, value: ctx })`,
      `\n  attach: () => { throw new Error("attach refused"); },\n  teardown: () => ${HOLD},`,
    ),
  );
  const modules = [
    { use: persistenceUse, config: { file: "./data/kestrel.db" } },
    {
      use: AUTHN_USE,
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
    { use: mfaUse, config: { secretKey: "ab".repeat(32), requireEnrollmentCode: true } },
    ...extra,
  ];
  writeFileSync(
    join(dir, "kestrel.config.ts"),
    `export default { modules: ${JSON.stringify(modules)}, triggers: [], http: null };\n`,
  );
  return dir;
}

async function stored(dir: string): Promise<{ rows: Record<string, unknown>[]; accountId: unknown }> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const config = await loadConfig(join(dir, "kestrel.config.ts"));
    const modules = await loadModules(dir, config);
    const server = await boot({
      config: {
        ...config,
        modules: config.modules.filter(
          (m) => m.use === PERSISTENCE_USE || m.use === "./slow-persistence.js" || m.use === AUTHN_USE,
        ),
      },
      modules,
      pipelines: [],
      root: dir,
      logger: silentLogger,
    });
    try {
      const db = server.contracts.get(PERSISTENCE);
      await createAuditPersistence(db);
      const entries = await db.findMany("audit_entries", {});
      const users = await db.findMany("authn_users", {});
      if (!users.ok) throw new Error(users.error.message);
      if (!entries.ok) throw new Error(entries.error.message);
      return { rows: entries.value.items.map((row) => ({ ...row })), accountId: users.value.items[0]?.id };
    } finally {
      await server.stop();
    }
  } finally {
    process.chdir(previous);
  }
}

const setPassword = (dir: string, password = PASSWORD, name = "admin") =>
  runWithInput(["user", "set-password", name], `${password}\n`, dir);
const resetMfa = (dir: string) => runWithInput(["user", "reset-mfa", "admin"], "", dir);

const COMMANDS = [
  { command: "set-password", run: setPassword, event: "user.passwordSet", done: "password set" },
  { command: "reset-mfa", run: resetMfa, event: "user.secondFactorReset", done: "second factor reset" },
] as const;

const audit: Entry = { use: AUDIT_USE, config: {} };

describe("kestrel user audit entry", { timeout: 120_000 }, () => {
  for (const { command, run, event, done } of COMMANDS) {
    it(`${command} stores one entry that names the account id and nothing else about anyone`, async () => {
      const dir = project("audit-entry", [audit]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("\nrecorded in the audit log\n");
        const { rows, accountId } = await stored(dir);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(Object.keys(row ?? {}).sort()).toEqual(["at", "event", "eventId", "id", "identityId", "ip", "params"]);
        expect(row).toMatchObject({ event, identityId: "cli", ip: null, params: { id: accountId } });
        expect(row?.params).toEqual({ id: accountId });
        expect(JSON.stringify(row)).not.toContain(PASSWORD);
        expect(JSON.stringify(row)).not.toContain("scrypt");
      } finally {
        removeDir(dir);
      }
    });

    it(`${command} goes through without an entry when the audit module cannot boot, and says why`, async () => {
      const dir = project("audit-boot", [{ use: AUDIT_USE, config: { retentionDays: -1 } }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stdout).not.toContain("audit");
        expect(result.stderr).toContain(`${done}, but no audit entry was written: boot failed in audit/persistence`);
        expect((await stored(dir)).rows).toEqual([]);
      } finally {
        removeDir(dir);
      }
    });

    it(`${command} goes through when the entry cannot be recorded, and says why`, async () => {
      const dir = project("audit-record", [{ use: "./failing-audit.js", config: {} }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stdout).not.toContain("audit");
        expect(result.stderr).toContain(`${done}, but no audit entry was written: `);
        expect(result.stderr).not.toContain("boot failed");
      } finally {
        removeDir(dir);
      }
    });
  }

  for (const { command, run, done } of COMMANDS) {
    it(`${command} names what the audit module threw`, async () => {
      const dir = project("audit-throws", [{ use: "./throwing-audit.js", config: {} }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stderr).toContain(`${done}, but no audit entry was written: the audit disk is gone`);
      } finally {
        removeDir(dir);
      }
    });

    it(`${command} prints its result and gives up on an audit entry that never settles`, async () => {
      const dir = project("audit-silent", [{ use: "./silent-audit.js", config: {} }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("sessions are ended");
        if (command === "reset-mfa") expect(result.stdout).toMatch(/^enrollment code: \S+$/m);
        expect(result.stderr).toContain(
          `${done}, but the audit entry was not confirmed within 5 s; it may still have been written`,
        );
        expect(result.stderr).not.toContain("no audit entry was written");
      } finally {
        removeDir(dir);
      }
    });

    it(`${command} prints its result and gives up on modules that never shut down`, async () => {
      const dir = project("audit-stuck", [{ use: "./stuck-audit.js", config: {} }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("recorded in the audit log");
        if (command === "reset-mfa") expect(result.stdout).toMatch(/^enrollment code: \S+$/m);
        expect(result.stderr).toContain(
          "audit/custom did not shut down within 5 s; the command ends without waiting for it",
        );
      } finally {
        removeDir(dir);
      }
    });
  }

  for (const { command, run, done } of COMMANDS) {
    it(`${command} skips an audit module whose setup does not finish and leaves no lock behind`, async () => {
      const dir = project("audit-hanging", [{ use: "./hanging-audit.js", config: {} }]);
      try {
        const result = await run(dir);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("sessions are ended");
        if (command === "reset-mfa") expect(result.stdout).toMatch(/^enrollment code: \S+$/m);
        expect(result.stderr).toContain(
          `${done}, but no audit entry was written: boot failed in audit/custom: setup() threw: it did not finish within 10 s`,
        );
        expect(readdirSync(join(dir, "data")).filter((file) => file.includes("lock"))).toEqual([]);
      } finally {
        removeDir(dir);
      }
    });
  }

  it("ends when the command fails after an audit setup was given up on", async () => {
    const dir = project("audit-hanging-twice", [{ use: "./hanging-audit.js", config: {} }], "./once-persistence.js");
    try {
      const result = await setPassword(dir);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("the database is gone");
    } finally {
      removeDir(dir);
    }
  });

  it("gives up on the teardown of an audit module that stopped the boot", async () => {
    const dir = project("audit-stuck-boot", [{ use: "./stuck-failing-audit.js", config: {} }]);
    try {
      const result = await setPassword(dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('password set for "admin"; its sessions are ended\n');
      expect(result.stderr).toContain("password set, but no audit entry was written: ");
      expect(result.stderr).toContain("attach refused");
    } finally {
      removeDir(dir);
    }
  });

  it("waits for a slow second-factor module", async () => {
    const dir = project("audit-slow-mfa", [audit], PERSISTENCE_USE, "./slow-mfa.js");
    try {
      const result = await resetMfa(dir);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("recorded in the audit log");
    } finally {
      removeDir(dir);
    }
  });

  it("waits for a slow persistence module and records the entry", async () => {
    const dir = project("audit-slow-db", [audit], "./slow-persistence.js");
    try {
      const result = await setPassword(dir);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("recorded in the audit log");
      writeFileSync(join(dir, "slow-persistence.js"), slowPersistence(0));
      expect((await stored(dir)).rows).toHaveLength(1);
    } finally {
      removeDir(dir);
    }
  });

  it("treats an audit module without the recording step like no audit module", async () => {
    const dir = project("audit-none", [{ use: "./other-audit.js", config: {} }]);
    try {
      const result = await setPassword(dir);
      expect(result).toEqual({ code: 0, stdout: 'password set for "admin"; its sessions are ended\n', stderr: "" });
    } finally {
      removeDir(dir);
    }
  });

  it("prints what it always printed without an audit module", async () => {
    const dir = project("audit-absent", []);
    try {
      expect(await setPassword(dir)).toEqual({
        code: 0,
        stdout: 'password set for "admin"; its sessions are ended\n',
        stderr: "",
      });
    } finally {
      removeDir(dir);
    }
  });

  it("stores no entry for a refused password or an unknown account", async () => {
    const dir = project("audit-refused", [audit]);
    try {
      expect((await setPassword(dir, "short")).code).toBe(1);
      expect((await setPassword(dir, PASSWORD, "nobody")).code).toBe(1);
      expect((await stored(dir)).rows).toEqual([]);
    } finally {
      removeDir(dir);
    }
  });

  it("stores no entry while a running server holds the database", async () => {
    const dir = project("audit-locked", [audit]);
    const previous = process.cwd();
    try {
      process.chdir(dir);
      const config = await loadConfig(join(dir, "kestrel.config.ts"));
      const modules = await loadModules(dir, config);
      const server = await boot({ config, modules, pipelines: [], root: dir, logger: silentLogger });
      try {
        const result = await setPassword(dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("is in use by another process");
      } finally {
        await server.stop();
        process.chdir(previous);
      }
      expect((await stored(dir)).rows).toEqual([]);
    } finally {
      process.chdir(previous);
      removeDir(dir);
    }
  });
});
