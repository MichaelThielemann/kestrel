import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commandRunner, resolveCredential, withSecretFile } from "./credentials.ts";
import { createHarness, LOCATION, SECRETS } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { Redactor } from "./redact.ts";

const SRC = dirname(fileURLToPath(import.meta.url));

function productionSources(): string[] {
  return filesUnder(SRC)
    .map((file) => relative(SRC, file).split("\\").join("/"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".fixture.ts"));
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe("secrets", () => {
  it("never shows a known credential in stdout, stderr, the journal, the manifest, the report or the kept working directory", async () => {
    const bucket = new MemoryBucket("secrets");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    const commandSecret = "cmd-secret-9f8e7d-from-a-password-manager";
    try {
      const envFile = join(h.root, "kestrel.environments.json");
      writeFileSync(
        envFile,
        readFileSync(envFile, "utf8").replace(
          '"secretAccessKey": {\n            "env": "OPS_SECRET_KEY"\n          }',
          '"secretAccessKey": { "command": ["pass", "show", "kestrel/ops"] }',
        ),
      );
      expect(readFileSync(envFile, "utf8")).toContain('"command"');
      const runCommand = async () => `${commandSecret}\n`;
      let failing = false;
      const stores = (): typeof store => {
        if (failing) throw new Error(`connection refused for key ${SECRETS.accessKeyId} with secret ${commandSecret}`);
        return store;
      };
      await h.app.start();
      await h.app.seed();
      h.app.run(`INSERT INTO pages VALUES ('leak', ?, 'body')`, `title mentioning ${commandSecret}`);
      await h.app.sync();
      const backup = await h.run(["backup", "create", "--freeze", "--json", "--keep"], { runCommand, stores });
      expect(backup.code).toBe(0);
      const restore = await h.run(
        [
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
          "--json",
          "--keep",
        ],
        { runCommand, stores },
      );
      expect(restore.code).toBe(0);
      failing = true;
      const failed = await h.run(["status", "--json"], { runCommand, stores });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("connection refused for key [redacted] with secret [redacted]");

      const texts = [...h.outputs];
      for (const [key, object] of bucket.objects)
        if (key.startsWith(LOCATION) && !key.endsWith(".sqlite") && !key.startsWith(`${LOCATION}objects/`))
          texts.push(new TextDecoder().decode(object.data));
      for (const file of filesUnder(join(h.root, "state")))
        if (!file.endsWith(".db")) texts.push(readFileSync(file, "utf8"));
      expect(texts.length).toBeGreaterThan(20);
      for (const text of texts) {
        expect(text).not.toContain(SECRETS.accessKeyId);
        expect(text).not.toContain(commandSecret);
      }
    } finally {
      await h.dispose();
    }
  });

  it("masks a credential holding quotes, backslashes and line breaks also where it appears JSON-escaped", async () => {
    const bucket = new MemoryBucket("secret-escaped");
    const inner = memoryStore(bucket);
    const commandSecret = 'pw"with\\quote\nsecond-line-4e5f';
    let failing = false;
    const store = {
      ...inner,
      list: async (prefix: string) => {
        if (failing && prefix === "") throw new Error(`listing refused for ${commandSecret}`);
        return inner.list(prefix);
      },
    };
    const h = createHarness({ store });
    try {
      const envFile = join(h.root, "kestrel.environments.json");
      writeFileSync(
        envFile,
        readFileSync(envFile, "utf8").replace(
          '"secretAccessKey": {\n            "env": "OPS_SECRET_KEY"\n          }',
          '"secretAccessKey": { "command": ["pass", "show", "kestrel/ops"] }',
        ),
      );
      const runCommand = async () => `${commandSecret}\n`;
      await h.app.start();
      await h.app.seed();
      failing = true;
      const failed = await h.run(["backup", "create", "--json"], { runCommand, stores: () => store });
      expect(failed.code).toBe(1);
      expect(String(failed.json.message)).toContain("listing refused for [redacted]");
      const texts = [...h.outputs];
      for (const [key, object] of bucket.objects)
        if (key.startsWith(`${LOCATION}runs/`)) texts.push(new TextDecoder().decode(object.data));
      for (const file of filesUnder(join(h.root, "state")))
        if (!file.endsWith(".db")) texts.push(readFileSync(file, "utf8"));
      expect(texts.some((text) => text.includes("listing refused for [redacted]"))).toBe(true);
      for (const text of texts) {
        expect(text).not.toContain(commandSecret);
        expect(text).not.toContain(JSON.stringify(commandSecret).slice(1, -1));
        expect(text).not.toContain("second-line-4e5f");
      }
    } finally {
      await h.dispose();
    }
  });

  it("writes a document verbatim and masks only the free text of its messages, also where a credential is part of fixed text", () => {
    const redactor = new Redactor();
    redactor.add("kestrel");
    const document = {
      schema: "kestrel-ops/backup@1",
      tool: { name: "@michaelthielemann/kestrel-ops" },
      data: {
        key: "kestrel-backups/runs/a",
        error: "denied for kestrel",
        checks: [{ name: "ready", detail: "kestrel answered 503" }],
        problems: ["kestrel is gone", { element: "kestrel-backups/x", message: "kestrel" }],
      },
    };
    expect(JSON.parse(redactor.document(document, 2))).toEqual({
      schema: "kestrel-ops/backup@1",
      tool: { name: "@michaelthielemann/kestrel-ops" },
      data: {
        key: "kestrel-backups/runs/a",
        error: "denied for [redacted]",
        checks: [{ name: "ready", detail: "[redacted] answered 503" }],
        problems: ["[redacted] is gone", { element: "kestrel-backups/x", message: "[redacted]" }],
      },
    });
  });

  it("finds a short credential in a value wherever it stands as a token of its own, and a long one anywhere", () => {
    const redactor = new Redactor();
    redactor.add("kestrel");
    redactor.add("p@ss-word");
    redactor.add("Sh0rtPass!");
    redactor.add("pw/with+sl");
    redactor.add("minioadmin");
    redactor.add("long-secret-0123456789abcdef");
    const held = [
      "kestrel",
      "https://kestrel@store.example.net",
      "https://user:kestrel@store.example.net/bucket",
      "https://user:p%40ss-word@store.example.net",
      "https://user:p@ss-word@store.example.net",
      "https://user:pw/with+sl@store.example.net",
      "AccountName=site;AccountKey=kestrel;",
      "key='kestrel'",
      "kestrel:Sh0rtPass!@db.example.net:5432/app",
      `{"accessKeyId":"kestrel","secretAccessKey":"Sh0rtPass!"}`,
      "Bearer Sh0rtPass!",
      "X-Api-Key: Sh0rtPass!",
      "--password Sh0rtPass!",
      "kestrel Sh0rtPass!",
      "minio:minioadmin",
      "secret: minioadmin",
      "Basic kestrel minioadmin",
      "pw=minioadmin!",
      "prefix-long-secret-0123456789abcdef-suffix",
    ];
    for (const value of held) expect(redactor.holds(value), value).toBe(true);
    for (const value of [
      "kestrel-media",
      "kestrel_media",
      "kestrels",
      "kestrel-ops/backup@1",
      "https://kestrel.example.net/kestrel",
      "bucket=kestrel-media",
      "site-media",
      "xminioadmin",
      "Sh0rtPass!2",
    ])
      expect(redactor.holds(value), value).toBe(false);
  });

  it("counts a dot or a slash next to a short credential as part of a name only when a name character lies beyond it", () => {
    const redactor = new Redactor();
    redactor.add("kestrel");
    redactor.add("Sh0rtPass!");
    redactor.add("minioadmin");
    for (const value of [
      "minioadmin.",
      "token=minioadmin.",
      "Sh0rtPass!.",
      "minioadmin/",
      "s3://minioadmin",
      "s3://kestrel",
      "/kestrel",
      "kestrel./",
    ])
      expect(redactor.holds(value), value).toBe(true);
    for (const value of [
      "kestrel.example.net",
      "https://kestrel.example.net/kestrel",
      "kestrel/media",
      "media/kestrel",
      "media./kestrel",
      "s3://kestrel.example.net",
      "kestrel-media",
      "x-minioadmin",
      "minioadmin_",
    ])
      expect(redactor.holds(value), value).toBe(false);
  });

  it("masks a known credential in the text of a question asked at the terminal", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("secret-prompt")) });
    try {
      await h.app.start();
      await h.app.seed();
      h.app.kill();
      h.app.stopEvidence = async () => [`platform log mentions ${SECRETS.accessKeyId}`];
      const asked: string[] = [];
      const frozen = await h.run(["backup", "create", "--freeze"], {
        prompt: async (question) => {
          asked.push(question);
          return "no";
        },
      });
      expect(frozen.code).toBe(1);
      expect(asked.join("\n")).toContain("platform log mentions [redacted]");
      expect(asked.join("\n")).not.toContain(SECRETS.accessKeyId);
    } finally {
      await h.dispose();
    }
  });

  it("masks a secret and its URL-encoded form, longest first, and ignores values too short to mask", () => {
    const redactor = new Redactor();
    redactor.add("a/b+c==secret");
    redactor.add("a/b");
    redactor.add("xyz");
    expect(redactor.apply("raw a/b+c==secret, encoded a%2Fb%2Bc%3D%3Dsecret, short xyz")).toBe(
      "raw [redacted], encoded [redacted], short xyz",
    );
  });

  it("resolves a credential from the environment or a command, and names neither the value nor the output when it fails", async () => {
    const redactor = new Redactor();
    expect(await resolveCredential({ env: "KEY" }, "prod.key", redactor, { KEY: "value-from-env" })).toBe(
      "value-from-env",
    );
    expect(
      await resolveCredential(
        { command: ["pass", "show", "x"] },
        "prod.secret",
        redactor,
        {},
        async () => "from-command-123\n",
      ),
    ).toBe("from-command-123");
    expect(redactor.apply("from-command-123 value-from-env")).toBe("[redacted] [redacted]");
    await expect(resolveCredential({ env: "MISSING" }, "prod.key", redactor, {})).rejects.toThrow(
      "prod.key: environment variable MISSING is not set",
    );
    await expect(resolveCredential({ command: ["false"] }, "prod.secret", redactor, {})).rejects.toThrow(
      /prod\.secret: the command false failed \(exited with 1\)/,
    );
  });

  it("names why a credential command failed: not found, too slow, too much output or its exit code", async () => {
    const redactor = new Redactor();
    await expect(
      resolveCredential({ command: ["kestrel-no-such-password-manager"] }, "prod.secret", redactor, {}),
    ).rejects.toThrow("prod.secret: the command kestrel-no-such-password-manager failed (not found on PATH)");
    await expect(
      resolveCredential(
        { command: [process.execPath, "-e", "setTimeout(() => {}, 5000)"] },
        "prod.secret",
        redactor,
        {},
        commandRunner({ timeoutMs: 200 }),
      ),
    ).rejects.toThrow(/failed \(did not finish within 0\.2 s\)/);
    await expect(
      resolveCredential(
        { command: [process.execPath, "-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024))"] },
        "prod.secret",
        redactor,
        {},
      ),
    ).rejects.toThrow(/failed \(printed more than 1 MiB\)/);
    await expect(
      resolveCredential({ command: [process.execPath, "-e", "process.exit(3)"] }, "prod.secret", redactor, {}),
    ).rejects.toThrow(/failed \(exited with 3\)/);
  });

  it("hands a secret to a child process only as a 0600 file that is removed afterwards, also when the use fails", async () => {
    let seen = "";
    await withSecretFile("vars: secret", async (file) => {
      seen = file;
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).toBe("vars: secret");
    });
    expect(existsSync(seen)).toBe(false);
    await expect(
      withSecretFile("x", async (file) => {
        seen = file;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(seen)).toBe(false);
  });
});

describe("source", () => {
  it("names no host route, host environment variable or host output prefix", () => {
    const forbidden = ["/api/", "KESTREL_S3_", "KESTREL_DATA_DIR", "site/"];
    const sources = productionSources();
    expect(sources.length).toBeGreaterThan(40);
    expect(sources).toContain("update/contentMigrations.ts");
    const hits = sources.flatMap((f) =>
      forbidden.filter((term) => readFileSync(join(SRC, f), "utf8").includes(term)).map((term) => `${f}: ${term}`),
    );
    expect(hits).toEqual([]);
  });

  it("spawns no external binary besides the configured app command, ps for a local app's start time, credential commands and the configured local start of a release", () => {
    const spawning = productionSources().filter((f) =>
      readFileSync(join(SRC, f), "utf8").includes('from "node:child_process"'),
    );
    expect(spawning.sort()).toEqual(["credentials.ts", "target.ts", "update/contentMigrations.ts"]);
    const calls = (file: string): string[] =>
      [
        ...readFileSync(join(SRC, file), "utf8").matchAll(
          /\b(spawn|execFileSync|execFile|exec|execSync|spawnSync|fork)\(([^,]+),/g,
        ),
      ].map((m) => `${m[1] ?? ""}(${(m[2] ?? "").trim()})`);
    expect(calls("target.ts")).toEqual(['execFileSync("ps")', "spawn(file)"]);
    expect(calls("update/contentMigrations.ts")).toEqual(["spawn(process.execPath)"]);
    expect(calls("update/localStartHolder.ts")).toEqual(["spawn(command)"]);
    for (const file of ["contentMigrations.ts", "localStartHolder.ts"])
      expect(readFileSync(join(SRC, "update", file), "utf8")).not.toMatch(/process\.env(?!\.PATH)/);
  });
});
