import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createAuthnMulti, hashPassword } from "@michaelthielemann/kestrel-authn-multi/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createHarness, LOCATION, PREFIXES } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations } from "./replica.ts";
import type { ObjectStore } from "./store.ts";

function failingOrigin(inner: ObjectStore): { store: ObjectStore; arm: () => void } {
  let armed = false;
  return {
    store: {
      ...inner,
      put: async (key, data, options) => {
        if (armed && key.startsWith(PREFIXES.replica) && key.endsWith("/origin.json")) {
          armed = false;
          throw new Error(`connection reset writing ${key}`);
        }
        return inner.put(key, data, options);
      },
    },
    arm: () => {
      armed = true;
    },
  };
}

describe("restore --to local --latest over an unfinished placement", () => {
  it("copies the generation before it, which holds the current state, and names the unfinished placement", async () => {
    const failing = failingOrigin(memoryStore(new MemoryBucket("latest-half-placement")));
    const h = createHarness({ store: failing.store });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`INSERT INTO pages VALUES ('news', 'News', 'Written after the backup')`);
      await h.app.export();
      await h.app.sync();
      failing.arm();
      expect(
        (
          await h.run([
            "restore",
            "--backup",
            String(backup.json.id),
            "--yes",
            "--answers",
            h.answers({ "access-changes": "accept" }),
          ])
        ).code,
      ).toBe(1);
      const half = (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name ?? "";
      expect(half).toMatch(/^\d{8}T\d{6}Z$/);

      const out = join(h.root, "latest");
      const copied = await h.run(["restore", "--to", "local", out, "--latest", "--yes", "--json"]);
      expect(copied.code).toBe(0);
      expect(copied.stderr).toContain(`generation ${half} is an unfinished placement`);
      const db = new DatabaseSync(join(out, "kestrel.db"));
      try {
        expect(
          db
            .prepare(`SELECT "id" FROM pages ORDER BY "id"`)
            .all()
            .map((row) => row.id),
        ).toEqual(["about", "contact", "home", "news"]);
      } finally {
        db.close();
      }
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --to local --at", () => {
  it("writes the replica's state at the time to <dir>/kestrel.db", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("local-at")) });
    try {
      const base = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(base);
        await h.app.start();
        await h.app.seed();
        vi.setSystemTime(base + 10_000);
        h.app.run(`INSERT INTO pages VALUES ('news', 'News', 'Written at ten seconds')`);
        await h.app.sync();
        vi.setSystemTime(base + 20_000);
        h.app.run(`DELETE FROM pages WHERE "id" = 'about'`);
        await h.app.sync();
      } finally {
        vi.useRealTimers();
      }
      const out = join(h.root, "at");
      const copied = await h.run(["restore", "--to", "local", out, "--at", new Date(base + 15_000).toISOString()]);
      expect(copied.code).toBe(0);
      expect(copied.stdout).toContain(`rebuilt up to ${new Date(base + 10_000).toISOString()}`);
      const db = new DatabaseSync(join(out, "kestrel.db"));
      try {
        expect(
          db
            .prepare(`SELECT "id" FROM pages ORDER BY "id"`)
            .all()
            .map((row) => row.id),
        ).toEqual(["about", "contact", "home", "news"]);
      } finally {
        db.close();
      }
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --to local --with-media into a directory that does not exist yet", () => {
  it("creates no directory before the confirm answer", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("local-no-mkdir")) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      expect(backup.code).toBe(0);
      const out = join(h.root, "fresh", "copy");
      const unanswered = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--with-media",
      ]);
      expect(unanswered.code).toBe(1);
      expect(unanswered.stderr).toContain('"confirm" needs an answer');
      expect(existsSync(join(h.root, "fresh"))).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it("removes the directories it created when the copy fails", async () => {
    const bucket = new MemoryBucket("local-cleanup");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      expect(backup.code).toBe(0);
      const object = [...bucket.objects.keys()].find((key) => key.startsWith(`${LOCATION}objects/media/m3/`));
      if (object === undefined) throw new Error("the backup's copy of an original expected");
      bucket.objects.delete(object);
      const out = join(h.root, "fresh", "copy");
      const failed = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--with-media",
        "--yes",
      ]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("is missing");
      expect(existsSync(join(h.root, "fresh"))).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it("leaves an existing directory as it found it when the copy fails", async () => {
    const bucket = new MemoryBucket("local-cleanup-existing");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      expect(backup.code).toBe(0);
      const object = [...bucket.objects.keys()].find((key) => key.startsWith(`${LOCATION}objects/media/m3/`));
      if (object === undefined) throw new Error("the backup's copy of an original expected");
      bucket.objects.delete(object);
      const out = join(h.root, "existing");
      mkdirSync(join(out, "blobs", "kept"), { recursive: true });
      const failed = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--with-media",
        "--yes",
      ]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("is missing");
      expect(readdirSync(out, { recursive: true }).map(String).sort()).toEqual(["blobs", join("blobs", "kept")]);
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --to local --scrub-accounts", () => {
  const HASH =
    "scrypt$0a1b2c3d4e5f60718293a4b5c6d7e8f9$deadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef";
  const ADDRESS = "203.0.113.77";
  const SECRET = "factor-secret-marker-5521";
  const QUEUED_ADDRESS = "198.51.100.42";
  const QUEUED_USER = "queued-editor-4410";
  const DELETED_USER = "leaving-editor-6620";
  const HEIR = "heir-editor-7781";

  function queue(h: ReturnType<typeof createHarness>): void {
    h.app.run(
      `CREATE TABLE events_queue ("id" TEXT PRIMARY KEY, "name" TEXT, "payload" TEXT, "pipeline" TEXT, "state" TEXT)`,
    );
    const identity = { id: "u1", claims: { username: QUEUED_USER, roles: ["admin"] } };
    const deleted = {
      event: "user.deleted",
      identity,
      ip: QUEUED_ADDRESS,
      params: { id: "u2" },
      id: "u2",
      result: { ok: true, username: DELETED_USER, reassignTo: { id: "u3", name: HEIR } },
    };
    const saved = { event: "page.saved", identity, ip: QUEUED_ADDRESS, id: "home" };
    h.app.run(
      `INSERT INTO events_queue VALUES ('q1', 'user.deleted', ?, 'onUserDeleted', 'done')`,
      JSON.stringify(deleted),
    );
    h.app.run(
      `INSERT INTO events_queue VALUES ('q2', 'page.saved', ?, 'onPageSaved', 'pending')`,
      JSON.stringify(saved),
    );
  }

  async function seeded(name: string, options: { queue?: boolean } = {}) {
    const h = createHarness({ store: memoryStore(new MemoryBucket(name)) });
    await h.app.start();
    await h.app.seed();
    h.app.run(`UPDATE authn_users SET "passwordHash" = ? WHERE "id" = 'u1'`, HASH);
    h.app.run(`UPDATE mfa_factors SET "secret" = ?`, SECRET);
    h.app.run(`UPDATE audit_entries SET "ip" = ?`, ADDRESS);
    if (options.queue !== false) queue(h);
    await h.app.sync();
    const backup = await h.run(["backup", "create", "--json"]);
    expect(backup.code).toBe(0);
    return { h, id: String(backup.json.id) };
  }

  const count = (file: string, table: string): number => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n);
    } finally {
      db.close();
    }
  };

  it("keeps accounts, factors and audit entries without the flag", async () => {
    const { h, id } = await seeded("scrub-off");
    try {
      const out = join(h.root, "plain");
      const copied = await h.run(["restore", "--to", "local", out, "--backup", id, "--json"]);
      expect(copied.code).toBe(0);
      expect(copied.json.scrubbed).toBeNull();
      const file = join(out, "kestrel.db");
      expect([
        count(file, "authn_users"),
        count(file, "mfa_factors"),
        count(file, "audit_entries"),
        count(file, "events_queue"),
        count(file, "pages"),
      ]).toEqual([2, 1, 1, 2, 3]);
      const bytes = readFileSync(file).toString("latin1");
      for (const marker of [HASH, ADDRESS, SECRET, QUEUED_ADDRESS, QUEUED_USER, DELETED_USER, HEIR])
        expect(bytes).toContain(marker);
    } finally {
      await h.dispose();
    }
  });

  it("empties the four tables, the pending event included, leaves the others and leaves no trace of their content in the file", async () => {
    const { h, id } = await seeded("scrub-on");
    try {
      const out = join(h.root, "scrubbed");
      const copied = await h.run(["restore", "--to", "local", out, "--backup", id, "--scrub-accounts", "--json"]);
      expect(copied.code).toBe(0);
      expect(copied.json.scrubbed).toEqual({ authn_users: 2, mfa_factors: 1, audit_entries: 1, events_queue: 2 });
      const file = join(out, "kestrel.db");
      expect([
        count(file, "authn_users"),
        count(file, "mfa_factors"),
        count(file, "audit_entries"),
        count(file, "events_queue"),
        count(file, "authn_sessions"),
      ]).toEqual([0, 0, 0, 0, 0]);
      expect([count(file, "pages"), count(file, "media_items")]).toEqual([3, 3]);
      const bytes = readFileSync(file).toString("latin1");
      for (const marker of [HASH, ADDRESS, SECRET, "editor", QUEUED_ADDRESS, QUEUED_USER, DELETED_USER, HEIR])
        expect(bytes).not.toContain(marker);
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("leaves a database the real login module starts on: the bootstrap user signs in, an earlier user does not", async () => {
    const { h, id } = await seeded("scrub-login");
    try {
      const out = join(h.root, "login");
      const copied = await h.run(["restore", "--to", "local", out, "--backup", id, "--scrub-accounts"]);
      expect(copied.code).toBe(0);
      expect(copied.stdout).toContain(
        "removed 2 account(s), 1 second factor(s), 1 audit entry and 2 queued event(s) from the copy",
      );
      const db = createPersistenceSqlite({ file: join(out, "kestrel.db") });
      try {
        const authn = await createAuthnMulti(
          {
            identifier: "username",
            minPasswordLength: 8,
            sessionTtlSeconds: 3600,
            adminPermission: "users.manage",
            bootstrap: { username: "local-admin", passwordHash: hashPassword("local password"), roles: ["admin"] },
          },
          db,
        );
        expect(expectOk(await authn.login({ username: "local-admin", password: "local password" }))).not.toBeNull();
        expect(expectOk(await authn.login({ username: "editor", password: "local password" }))).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      await h.dispose();
    }
  });

  it("clears the account ids the rows of applied recoveries hold", async () => {
    const { h } = await seeded("scrub-recovery");
    try {
      for (const table of ["authn_recoveries", "mfa_recoveries"]) {
        h.app.run(
          `CREATE TABLE ${table} ("id" TEXT PRIMARY KEY, "appliedAt" REAL, "userId" TEXT, "eventId" TEXT, "announced" INTEGER)`,
        );
        h.app.run(`INSERT INTO ${table} VALUES ('r1', 1, 'recovered-account-9917', 'e1', 0)`);
      }
      await h.app.sync();
      const backup = await h.run(["backup", "create", "--json"]);
      const out = join(h.root, "scrubbed-recoveries");
      const copied = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--scrub-accounts",
        "--json",
      ]);
      expect(copied.code).toBe(0);
      const file = join(out, "kestrel.db");
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        for (const table of ["authn_recoveries", "mfa_recoveries"])
          expect(db.prepare(`SELECT "userId", "announced" FROM ${table}`).all()).toEqual([
            { userId: null, announced: 1 },
          ]);
      } finally {
        db.close();
      }
      expect(readFileSync(file).toString("latin1")).not.toContain("recovered-account-9917");
    } finally {
      await h.dispose();
    }
  });

  it("counts 0 queued events when the database has no event queue", async () => {
    const { h, id } = await seeded("scrub-no-queue", { queue: false });
    try {
      const copied = await h.run([
        "restore",
        "--to",
        "local",
        join(h.root, "no-queue"),
        "--backup",
        id,
        "--scrub-accounts",
        "--json",
      ]);
      expect(copied.code).toBe(0);
      expect(copied.json.scrubbed).toEqual({ authn_users: 2, mfa_factors: 1, audit_entries: 1, events_queue: 0 });
    } finally {
      await h.dispose();
    }
  });

  it("refuses --keep-sessions with exit 2 before it touches the store", async () => {
    const { h, id } = await seeded("scrub-keep");
    try {
      const out = join(h.root, "both");
      const refused = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        id,
        "--scrub-accounts",
        "--keep-sessions",
      ]);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("--scrub-accounts");
      expect(existsSync(out)).toBe(false);
    } finally {
      await h.dispose();
    }
  });
});
