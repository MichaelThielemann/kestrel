import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checksumDocument, checksumKey } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { describe, expect, it } from "vitest";
import { createHarness, LOCATION, PREFIXES, SECRETS } from "./harness.fixture.ts";
import { environmentProblems, loadEnvironments, type Environment } from "./environments.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import type { TargetDeps } from "./target.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const env = (app: Partial<Environment["app"]>, backups = "kestrel-backups/"): Environment => ({
  production: true,
  target: { adapter: "fake" },
  storage: { bucket: "b", prefix: "" },
  app: {
    replicaPrefix: "database/",
    mediaPrefix: "media/",
    deliveryPrefix: "www/",
    derivedPrefixes: ["media-variants/"],
    foreignPrefixes: [],
    media: { collection: "media_items", keyField: "key", checksumField: "checksum" },
    ...app,
  },
  backups: { prefix: backups, retention: { cutover: 5, scheduled: 14, manual: 10, "pre-restore": 5 } },
});

describe("environment checks", () => {
  it("flags app prefixes inside each other, derived prefixes included", () => {
    expect(environmentProblems(env({}))).toEqual([]);
    expect(environmentProblems(env({ derivedPrefixes: ["www/variants/"] }))).toEqual([
      "the delivery prefix www/ overlaps the derived prefix www/variants/",
    ]);
    expect(environmentProblems(env({ derivedPrefixes: ["media/variants/"] }))).toEqual([
      "the media prefix media/ overlaps the derived prefix media/variants/",
    ]);
    expect(environmentProblems(env({ mediaPrefix: "database/media/" }))).toEqual([
      "the replica prefix database/ overlaps the media prefix database/media/",
    ]);
    expect(environmentProblems(env({}, "www/kestrel-backups/"))).toEqual([
      "the backup location www/kestrel-backups/ overlaps the app prefix www/",
    ]);
  });

  it("refuses every writing command with exit 2 while the backup location lies inside an app prefix, and writes nothing", async () => {
    const bucket = new MemoryBucket("overlap");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      const good = await h.run(["backup", "create", "--json"]);
      expect(good.code).toBe(0);
      const backupKeys = [...bucket.objects.keys()].filter((k) => k.startsWith(LOCATION));
      h.editEnvironments((file) => {
        const prod = file.environments.prod ?? {};
        prod.backups = { prefix: `${PREFIXES.delivery}${LOCATION}` };
      });
      const before = new Map([...bucket.objects].map(([k, o]) => [k, o.etag]));
      for (const args of [
        ["backup", "create", "--freeze", "--yes"],
        ["backup", "verify", String(good.json.id)],
        ["backup", "prune", "--yes"],
        ["restore", "--backup", String(good.json.id), "--yes"],
      ]) {
        const refused = await h.run(args);
        expect(refused.code, args.join(" ")).toBe(2);
        expect(refused.stderr, args.join(" ")).toContain(
          `the backup location ${PREFIXES.delivery}${LOCATION} overlaps the app prefix ${PREFIXES.delivery}`,
        );
      }
      expect(new Map([...bucket.objects].map(([k, o]) => [k, o.etag]))).toEqual(before);
      expect([...bucket.objects.keys()].filter((k) => k.startsWith(LOCATION))).toEqual(backupKeys);
      expect((await h.app.status()).state).toBe("started");
      expect((await h.run(["status"])).code).toBe(1);
    } finally {
      await h.dispose();
    }
  });
});

describe("--answers", () => {
  it("reads a relative answers file from the directory the tool was called in, also when the environments file lies elsewhere, as in a bundle", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("answers-cwd")) });
    const caller = tempDir("kestrel-ops-caller-");
    const before = process.cwd();
    try {
      await h.app.start();
      await h.app.seed();
      writeFileSync(join(caller, "answers.json"), JSON.stringify({ "unsealed-stop": "accept" }));
      h.app.kill();
      process.chdir(caller);
      const run = await h.run(["backup", "create", "--freeze", "--answers", "answers.json", "--json"]);
      expect(run.stderr).not.toContain("ENOENT");
      expect(run.code).toBe(0);
    } finally {
      process.chdir(before);
      rmSync(caller, { recursive: true, force: true });
      await h.dispose();
    }
  });

  it("reports a missing or unreadable answers file as a configuration error with exit 2", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("answers-missing")) });
    try {
      const missing = await h.run(["backup", "list", "--answers", join(h.root, "nowhere.json")]);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain("--answers");
      writeFileSync(join(h.root, "broken.json"), "{ not json");
      const broken = await h.run(["backup", "list", "--answers", join(h.root, "broken.json")]);
      expect(broken.code).toBe(2);
      expect(broken.stderr).toContain("--answers");
    } finally {
      await h.dispose();
    }
  });
});

describe("app credentials", () => {
  it("resolves them only for status, so backup and restore run without them", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("app-credentials")) });
    try {
      h.editEnvironments((file) => {
        const app = file.environments.prod?.app;
        if (typeof app === "object" && app !== null)
          Reflect.set(app, "credentials", {
            accessKeyId: { env: "APP_ACCESS_KEY" },
            secretAccessKey: { env: "APP_SECRET_KEY" },
          });
      });
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      expect(backup.stderr).toBe("");
      expect(backup.code).toBe(0);
      const list = await h.run(["backup", "list"]);
      expect(list.code).toBe(0);
      const status = await h.run(["status"]);
      expect(status.code).toBe(2);
      expect(status.stderr).toContain("environment variable APP_ACCESS_KEY is not set");
    } finally {
      await h.dispose();
    }
  });
});

describe("what a target adapter gets", () => {
  it("masks the credentials of the run in the text of another program", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("adapter-deps")) });
    try {
      let deps: TargetDeps | undefined;
      const fake = (_config: Record<string, unknown>, given: TargetDeps): typeof h.app => {
        deps = given;
        return h.app;
      };
      await h.run(["backup", "list"], { targets: { fake } });
      expect(deps?.redact?.(`the login with ${SECRETS.secretAccessKey} was refused`)).toBe(
        "the login with [redacted] was refused",
      );
    } finally {
      await h.dispose();
    }
  });
});

describe("replica signing key", () => {
  it("reads app.replicaSigningKey from its source and refuses to back up a replica whose checksums it did not sign", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("replica-signing")) });
    try {
      h.editEnvironments((file) => {
        const app = file.environments.prod?.app;
        if (typeof app === "object" && app !== null)
          Reflect.set(app, "replicaSigningKey", { env: "REPLICA_SIGNING_KEY" });
      });
      await h.app.start();
      await h.app.seed();
      const unset = await h.run(["backup", "create", "--json"]);
      expect(unset.code).toBe(2);
      expect(unset.stderr).toContain("prod.app.replicaSigningKey: environment variable REPLICA_SIGNING_KEY is not set");
      const key = "a-signing-key-of-at-least-thirty-two-characters";
      const env = {
        OPS_ACCESS_KEY: SECRETS.accessKeyId,
        OPS_SECRET_KEY: SECRETS.secretAccessKey,
        REPLICA_SIGNING_KEY: key,
      };
      const refused = await h.run(["backup", "create", "--json"], { env });
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("carries no signature");
      expect(refused.stderr).toContain("; no backup was written\nhint: ");
      expect(refused.stderr).toContain("remove app.replicaSigningKey only if");
      expect(refused.stderr).not.toMatch(/start on an empty disk|may still hold a sound database|requireSignatures/);
      expect(refused.stdout + refused.stderr).not.toContain(key);
      const point = await h.run(
        ["restore", "--to", "local", join(h.root, "copy"), "--at", new Date(Date.now() + 60_000).toISOString()],
        { env },
      );
      expect(point.stderr).toContain(
        "hint: choose a time since the app signs its replica, or a backup from before it; remove app.replicaSigningKey only if the app has no signingKey\n",
      );
    } finally {
      await h.dispose();
    }
  });

  it("points to app.replicaSigningKey when the replica is signed with another key, and calls the generation neither damaged nor lost", async () => {
    const bucket = new MemoryBucket("replica-signed-otherwise");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      h.editEnvironments((file) =>
        Reflect.set(Object(file.environments.prod?.app), "replicaSigningKey", { env: "REPLICA_SIGNING_KEY" }),
      );
      await h.app.start();
      await h.app.seed();
      for (const [key, object] of [...bucket.objects])
        if (key.startsWith(PREFIXES.replica) && /\.(db|wal)$/.test(key))
          await store.put(
            checksumKey(key),
            checksumDocument(object.data, {
              signing: { key: "the-signing-key-the-app-itself-has", prefix: PREFIXES.replica },
              key,
            }),
          );
      const env = {
        OPS_ACCESS_KEY: SECRETS.accessKeyId,
        OPS_SECRET_KEY: SECRETS.secretAccessKey,
        REPLICA_SIGNING_KEY: "a-signing-key-of-at-least-thirty-two-characters",
      };
      const backup = await h.run(["backup", "create"], { env });
      const copy = await h.run(["restore", "--to", "local", join(h.root, "copy"), "--latest"], { env });
      for (const refused of [backup, copy]) {
        expect(refused.code).toBe(1);
        expect(refused.stderr).toMatch(
          /cannot rebuild generation \S+: the checksum \S+snapshot\.db\.sha256 carries a signature that does not match app\.replicaSigningKey, so this kestrel-ops and the app hold different keys, or someone without the key changed the replica/,
        );
        expect(refused.stderr).toContain(
          "hint: set app.replicaSigningKey to the signingKey of the app's replication, then run the command again",
        );
        expect(refused.stderr).not.toMatch(/start on an empty disk|replication\.snapshot|requireSignatures|damaged/);
      }
      const point = await h.run(
        ["restore", "--to", "local", join(h.root, "copy"), "--at", new Date(Date.now() + 60_000).toISOString()],
        { env },
      );
      expect(point.stderr).toContain(
        "hint: set app.replicaSigningKey to the signingKey of the app's replication; when it is that one, the app had another at that time: choose a later time, or a backup from that time\n",
      );
    } finally {
      await h.dispose();
    }
  });
});

describe("project and storage configuration", () => {
  it("reads the project's package.json only for commands that write a manifest, and names it when it is not JSON", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("broken-manifest")) });
    try {
      await h.app.start();
      await h.app.seed();
      writeFileSync(join(h.root, "package.json"), "{ dependencies: ");
      expect((await h.run(["backup", "list"])).code).toBe(0);
      const backup = await h.run(["backup", "create"]);
      expect(backup.code).toBe(2);
      expect(backup.stderr).toContain(`${join(h.root, "package.json")} is not valid JSON`);
    } finally {
      await h.dispose();
    }
  });

  it("requires a region next to an endpoint and names the field", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("no-region")) });
    try {
      h.editEnvironments((file) => {
        const storage = file.environments.prod?.storage;
        if (typeof storage === "object" && storage !== null) Reflect.set(storage, "endpoint", "http://127.0.0.1:9");
      });
      const list = await h.run(["backup", "list"]);
      expect(list.code).toBe(2);
      expect(list.stderr).toContain("environments.prod.storage.region");
    } finally {
      await h.dispose();
    }
  });
});

describe("update.secretEnvNames", () => {
  const load = (names: unknown): { names: readonly string[] | undefined; error: string | null } => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("secret-env-names")) });
    try {
      h.editEnvironments((file) =>
        Reflect.set(Object(file.environments.prod), "update", names === undefined ? {} : { secretEnvNames: names }),
      );
      try {
        return { names: loadEnvironments(h.root).prod?.update?.secretEnvNames, error: null };
      } catch (cause) {
        return { names: undefined, error: cause instanceof Error ? cause.message : String(cause) };
      }
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  };

  it("accepts a list of variable names and loads a file without it", () => {
    expect(load(["ANALYTICS_ID", "smtp_user"])).toEqual({ names: ["ANALYTICS_ID", "smtp_user"], error: null });
    expect(load(undefined)).toEqual({ names: undefined, error: null });
  });

  it("rejects a value that is not a list of variable names and names the field", () => {
    for (const value of ["ANALYTICS_ID", { name: "X" }, [1], ["with space"], [""]])
      expect(load(value).error, JSON.stringify(value)).toContain("environments.prod.update.secretEnvNames");
  });
});

describe("age limits", () => {
  const load = (
    change: (prod: Record<string, unknown>) => void,
  ): { loaded: Environment | undefined; error: string | null } => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("age-limits")) });
    try {
      h.editEnvironments((file) => change(file.environments.prod ?? {}));
      try {
        return { loaded: loadEnvironments(h.root).prod, error: null };
      } catch (cause) {
        return { loaded: undefined, error: cause instanceof Error ? cause.message : String(cause) };
      }
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  };

  it("loads a file without them, and with both set", () => {
    const plain = load(() => undefined);
    expect(plain.error).toBeNull();
    expect(plain.loaded?.app.replicaMaxAgeHours).toBeUndefined();
    expect(plain.loaded?.backups.maxAgeHours).toBeUndefined();
    const set = load((prod) => {
      Reflect.set(Object(prod.backups), "retention", { maxAgeDays: 90 });
      Reflect.set(Object(prod.app), "replicaMaxAgeHours", 48);
      Reflect.set(Object(prod.backups), "maxAgeHours", 25);
    });
    expect(set.error).toBeNull();
    expect(set.loaded?.app.replicaMaxAgeHours).toBe(48);
    expect(set.loaded?.backups.maxAgeHours).toBe(25);
    expect(set.loaded?.backups.retention).toEqual({
      cutover: 5,
      scheduled: 14,
      manual: 10,
      "pre-restore": 5,
      maxAgeDays: 90,
    });
    expect(plain.loaded?.backups.retention.maxAgeDays).toBeUndefined();
  });

  it("rejects a value that is not a positive whole number and names the field", () => {
    for (const value of [0, -3, 1.5, "26"]) {
      expect(load((prod) => Reflect.set(Object(prod.app), "replicaMaxAgeHours", value)).error, String(value)).toContain(
        "environments.prod.app.replicaMaxAgeHours",
      );
      expect(load((prod) => Reflect.set(Object(prod.backups), "maxAgeHours", value)).error, String(value)).toContain(
        "environments.prod.backups.maxAgeHours",
      );
      expect(
        load((prod) => Reflect.set(Object(prod.backups), "retention", { maxAgeDays: value })).error,
        String(value),
      ).toContain("environments.prod.backups.retention.maxAgeDays");
    }
  });
});
