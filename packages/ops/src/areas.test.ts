import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { afterEach, describe, expect, it } from "vitest";
import { AreaMap, resolveEnvironment, type AreaFacts, type BlobArea } from "./areas.ts";
import { deniedStore, type DeniedCall } from "./deniedStore.fixture.ts";
import { loadEnvironments, type Environment } from "./environments.ts";
import { createHarness, LOCATION, PREFIXES, type Harness, type RunOutcome } from "./harness.fixture.ts";
import { fromJsonl, keys, type Manifest } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { StoreError, type ObjectStore } from "./store.ts";

const REPLICA: BlobArea = { prefix: PREFIXES.replica, role: "replica", module: "replication/sqlite" };
const ORIGINALS: BlobArea = { prefix: PREFIXES.media, role: "originals", module: "media/default" };
const DELIVERY: BlobArea = { prefix: PREFIXES.delivery, role: "delivery", module: "delivery/static" };
const DERIVED: BlobArea = { prefix: PREFIXES.derived, role: "derived", module: "images/default" };
const REDIRECTS: BlobArea = { prefix: "redirects.json", role: "delivery", module: "redirects/default" };
const COPIES: BlobArea = {
  prefix: "copies/site.db",
  rest: "(-sha256)?(\\.[0-9]{4})?",
  role: "derived",
  module: "backup/blobstore",
};
const NAMED = [REPLICA, ORIGINALS, DELIVERY, DERIVED];

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

type AppSettings = Record<string, unknown>;

async function project(app: AppSettings | null, store = memoryStore(new MemoryBucket("areas"))): Promise<Harness> {
  const h = createHarness({ store });
  harnesses.push(h);
  await h.app.start();
  await h.app.seed();
  if (app !== null)
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.app = app;
    });
  return h;
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const idOf = (outcome: RunOutcome): string => String(outcome.json.id);
const listOf = async (h: Harness, key: string): Promise<string[]> =>
  fromJsonl((await h.store.get(LOCATION + key)) ?? new Uint8Array())
    .map((entry) => String(Reflect.get(Object(entry), "key")))
    .sort();
const textOf = async (h: Harness, key: string): Promise<string | null> => {
  const data = await h.store.get(key);
  return data === null ? null : new TextDecoder().decode(data);
};

const FILE = {
  replicaPrefix: PREFIXES.replica,
  mediaPrefix: PREFIXES.media,
  deliveryPrefix: PREFIXES.delivery,
  derivedPrefixes: [PREFIXES.derived],
};

describe("the places of the files when the settings and the modules name them", () => {
  it("takes them from the modules when kestrel.environments.json names none", async () => {
    const h = await project({});
    const host = { blobAreas: NAMED };
    const created = await h.run(["backup", "create", "--json"], { host });
    expect(created.code, created.stderr).toBe(0);
    expect(created.json).toMatchObject({
      manifest: {
        site: { prefix: PREFIXES.delivery },
        stored: { count: 0 },
        areas: {
          replica: PREFIXES.replica,
          originals: PREFIXES.media,
          delivery: PREFIXES.delivery,
          derived: [{ prefix: PREFIXES.derived }],
        },
      },
    });
    expect(await listOf(h, keys.blobs(idOf(created)))).toContain(`${PREFIXES.media}m1/harbour.jpg`);
    const status = await h.run(["status", "--json"], { host });
    expect(status.json).toMatchObject({ ok: true, problems: [], warnings: [], areas: { originals: PREFIXES.media } });
  });

  it("goes on as before when both name the same place, and when only kestrel.environments.json names them", async () => {
    const h = await project(null);
    for (const host of [{ blobAreas: NAMED }, {}]) {
      const created = await h.run(["backup", "create", "--json"], { host });
      expect([created.code, created.stderr]).toEqual([0, ""]);
      expect((await h.run(["status", "--json"], { host })).json).toMatchObject({
        ok: true,
        problems: [],
        warnings: [],
      });
    }
  });

  it("refuses every writing command with exit 2 when they differ, naming both values, the module and the line to remove", async () => {
    const h = await project(null);
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    const host = { blobAreas: [REPLICA, { ...ORIGINALS, prefix: "uploads/" }, DELIVERY, DERIVED] };
    const before = [...(await h.store.list(""))].map((info) => info.key);
    for (const args of [
      ["backup", "create"],
      ["backup", "prune", "--yes"],
      ["restore", "--backup", backup, "--yes"],
      ["restore", "--at", "2026-12-24T00:00:00Z", "--yes"],
    ]) {
      const refused = await h.run([...args, "--json"], { host });
      expect(refused.code, args.join(" ")).toBe(2);
      expect(refused.json).toMatchObject({
        ok: false,
        code: "area-differs",
        element: "app.mediaPrefix",
        message:
          "kestrel.environments.json: app.mediaPrefix is media/, but the configuration of the modules puts the uploaded files under uploads/ (media/default)",
      });
      expect(refused.stderr).toContain(
        "hint: remove the line mediaPrefix from app of the environment; the prefix of the module then applies",
      );
    }
    expect((await h.store.list("")).map((info) => info.key)).toEqual(before);
    expect((await h.app.status()).state).toBe("started");
    const status = await h.run(["status", "--json"], { host });
    expect(status.code).toBe(1);
    expect(status.json.problems).toEqual([
      expect.stringMatching(
        /app\.mediaPrefix is media\/, but .* under uploads\/ \(media\/default\); remove the line mediaPrefix/,
      ),
    ]);
    expect((await h.run(["backup", "list"], { host })).code).toBe(0);
    expect((await h.run(["backup", "verify", backup], { host })).code).toBe(0);
  });

  it("restores after the named line is removed", async () => {
    const h = await project(null);
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.app.deleteMedia("m1");
    const host = { blobAreas: NAMED };
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.app = { ...FILE, mediaPrefix: "elsewhere/" };
    });
    const args = [
      "restore",
      "--backup",
      backup,
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
      "--json",
    ];
    const refused = await h.run(args, { host });
    expect([refused.code, refused.json.code]).toEqual([2, "area-differs"]);
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.app = { ...FILE, mediaPrefix: undefined };
    });
    const restored = await h.run(args, { host });
    expect(restored.code, restored.stderr).toBe(0);
    expect(await h.store.head(`${PREFIXES.media}m1/harbour.jpg`)).not.toBeNull();
  });

  it("refuses with exit 2 when nobody names a place, saying which is missing, why, and how to enter it", async () => {
    const h = await project({ ...FILE, deliveryPrefix: undefined });
    const plain = await h.run(["backup", "create", "--json"]);
    expect(plain.code).toBe(2);
    expect(plain.json).toMatchObject({
      code: "area-unnamed",
      element: "app.deliveryPrefix",
      message:
        "kestrel.environments.json: app.deliveryPrefix is missing, and no module of the project names it, so the place of the files of the public site is unknown",
    });
    expect(plain.stderr).toContain(
      "hint: add deliveryPrefix to app of the environment, with the prefix the app is configured with",
    );
    const failed = await h.run(["backup", "create", "--json"], {
      host: { blobAreasProblem: "nuxt prepare ended with exit code 1" },
    });
    expect(failed.json.message).toBe(
      "kestrel.environments.json: app.deliveryPrefix is missing, and the modules could not name it: nuxt prepare ended with exit code 1, so the place of the files of the public site is unknown",
    );
    const status = await h.run(["status", "--json"]);
    expect(status.code).toBe(1);
    expect(status.json).toMatchObject({
      problems: [expect.stringContaining("app.deliveryPrefix is missing")],
      areas: { delivery: null },
    });
  });

  it("still reports the state of the environment while the place of the replica is unknown", async () => {
    const h = await project({ mediaPrefix: PREFIXES.media, deliveryPrefix: PREFIXES.delivery });
    const status = await h.run(["status", "--json"]);
    expect([status.code, status.json.ok]).toEqual([1, false]);
    expect(status.json).toMatchObject({
      problems: [expect.stringContaining("app.replicaPrefix is missing")],
      replica: { generations: 0, newest: null },
    });
  });

  it("goes on with the settings and says why when the modules could not name their areas", async () => {
    const h = await project(null);
    const host = { blobAreasProblem: "the configuration does not load" };
    const created = await h.run(["backup", "create", "--json"], { host });
    expect(created.code).toBe(0);
    expect(created.stderr).toContain(
      "warning: the modules of the project could not name where they keep their files: the configuration does not load; the prefixes of kestrel.environments.json apply",
    );
    expect((await h.run(["status", "--json"], { host })).json).toMatchObject({
      ok: true,
      warnings: [expect.stringContaining("the configuration does not load")],
    });
  });
});

describe("resolving the areas of an environment", () => {
  const environment = (app: Partial<Environment["app"]> = {}): Environment => ({
    production: true,
    target: { adapter: "fake" },
    storage: { bucket: "b", prefix: "" },
    app: {
      foreignPrefixes: [],
      media: { collection: "media_items", keyField: "key", checksumField: "checksum" },
      ...app,
    },
    backups: { prefix: LOCATION, retention: { cutover: 5, scheduled: 14, manual: 10, "pre-restore": 5 } },
  });
  const codes = (app: Partial<Environment["app"]>, facts: AreaFacts): string[] =>
    resolveEnvironment(environment(app), facts).findings.map((finding) => `${finding.code} ${finding.setting}`);
  const areasOf = (app: Partial<Environment["app"]>, facts: AreaFacts): unknown =>
    resolveEnvironment(environment(app), facts).env.app.areas;

  it("adds up areas of one role inside each other, and keeps a single file of the public site beside its folder", () => {
    const blobAreas = [
      REPLICA,
      ORIGINALS,
      DELIVERY,
      { prefix: `${PREFIXES.delivery}media/`, role: "delivery", module: "images/default" },
      REDIRECTS,
    ];
    expect(codes({}, { blobAreas })).toEqual([]);
    expect(areasOf({}, { blobAreas })).toMatchObject({
      delivery: PREFIXES.delivery,
      furtherDelivery: [{ prefix: "redirects.json" }],
    });
  });

  it("takes a single file for no place of the public site, neither beside a setting nor without one", () => {
    const blobAreas = [REPLICA, ORIGINALS, REDIRECTS];
    expect(codes({ deliveryPrefix: PREFIXES.delivery }, { blobAreas })).toEqual([]);
    expect(codes({}, { blobAreas })).toEqual(["area-unnamed app.deliveryPrefix"]);
  });

  it("holds in an area with a pattern only the keys the pattern matches as a whole", () => {
    const map = AreaMap.of(resolveEnvironment(environment(), { blobAreas: [...NAMED, REDIRECTS, COPIES] }).env);
    const roles = (names: string[]): string[] => names.map((key) => map.roleOf(key));
    expect(roles(["redirects.json", "redirects.json.old-list", "redirects.json/a"])).toEqual([
      "delivery",
      "stored",
      "stored",
    ]);
    expect(
      roles(["copies/site.db", "copies/site.db-sha256", "copies/site.db.2026", "copies/site.db-sha256.2026"]),
    ).toEqual(["derived", "derived", "derived", "derived"]);
    expect(roles(["copies/site.db.notes", "copies/site.db.2026.txt", "copies/site.db-shm", "copies/other.db"])).toEqual(
      ["stored", "stored", "stored", "stored"],
    );
  });

  it("takes a prefix without a slash for a place only when the module says that everything beginning with it is its own", () => {
    const blobAreas = [{ ...REPLICA, prefix: "database", rest: ".*" }, ORIGINALS, DELIVERY];
    expect(codes({}, { blobAreas })).toEqual([]);
    const map = AreaMap.of(resolveEnvironment(environment(), { blobAreas }).env);
    expect(["databasegen/1/snapshot", "data"].map((key) => map.roleOf(key))).toEqual(["replica", "stored"]);
    expect(codes({}, { blobAreas: [{ ...REPLICA, prefix: "database" }, ORIGINALS, DELIVERY] })).toEqual([
      "area-unnamed app.replicaPrefix",
    ]);
  });

  it("goes on with the areas some modules named and says which others it lacks", () => {
    const { findings, notice } = resolveEnvironment(environment(), {
      blobAreas: NAMED,
      blobAreasProblem: "kestrel.config.ts: the module shop cannot be found",
    });
    expect(findings).toEqual([]);
    expect(notice).toBe(
      "not every module of the project could name where it keeps its files: kestrel.config.ts: the module shop cannot be found; files outside the named places count as stored content",
    );
  });

  it("asks for the main place when the modules name several, and keeps the others once it is named", () => {
    const blobAreas = [REPLICA, DELIVERY, ORIGINALS, { prefix: "archive/", role: "originals", module: "archive" }];
    expect(codes({}, { blobAreas })).toEqual(["area-several app.mediaPrefix"]);
    expect(codes({ mediaPrefix: PREFIXES.media }, { blobAreas })).toEqual([]);
    expect(areasOf({ mediaPrefix: PREFIXES.media }, { blobAreas })).toMatchObject({
      originals: PREFIXES.media,
      stored: [{ prefix: "archive/", module: "archive" }],
    });
  });

  it("refuses the originals at the top of the store, and counts files the app writes again there as stored content", () => {
    expect(codes({}, { blobAreas: [REPLICA, { ...ORIGINALS, prefix: "" }, DELIVERY] })).toEqual([
      "area-whole-store app.mediaPrefix",
    ]);
    const blobAreas = [REPLICA, ORIGINALS, DELIVERY, { ...DERIVED, prefix: "" }];
    expect(codes({}, { blobAreas })).toEqual([]);
    expect(AreaMap.of(resolveEnvironment(environment(), { blobAreas }).env).roleOf("thumb.webp")).toBe("stored");
  });

  it("lets no foreign prefix take files out of an area, whether it covers the area or lies in it", () => {
    const map = AreaMap.of(
      resolveEnvironment(environment({ foreignPrefixes: ["other-system/", "media/other/", "www/"] }), {
        blobAreas: NAMED,
      }).env,
    );
    expect(
      ["other-system/a", "media/other/a", "www/index.html", "loose.txt", `${LOCATION}objects/a`].map((key) =>
        map.roleOf(key),
      ),
    ).toEqual(["foreign", "originals", "delivery", "stored", "backups"]);
  });

  it("counts an area with a role it does not know as stored content", () => {
    expect(
      areasOf({}, { blobAreas: [...NAMED, { prefix: "ledger/", role: "archive", module: "ledger" }] }),
    ).toMatchObject({ stored: [{ prefix: "ledger/", role: "archive", module: "ledger" }] });
  });

  it("lets the settings win for a command that must not depend on the comparison", () => {
    const { findings, env } = resolveEnvironment(
      environment(FILE),
      { blobAreas: [REPLICA, { ...ORIGINALS, prefix: "uploads/" }, DELIVERY] },
      true,
    );
    expect([findings, env.app.mediaPrefix]).toEqual([[], PREFIXES.media]);
  });

  it("does not take facts that are no areas", () => {
    const { findings } = resolveEnvironment(
      environment(),
      boundaryCast<AreaFacts>(JSON.parse('{ "blobAreas": [{ "prefix": "media/" }] }'), "json"),
    );
    expect(findings[0]?.message).toContain("the host names an area without a prefix, a role or a module");
    const broken = resolveEnvironment(environment(), { blobAreas: [...NAMED, { ...REDIRECTS, rest: "(" }] });
    expect(broken.findings[0]?.message).toContain(
      "the host names an area without a prefix, a role or a module, or with a pattern that is no regular expression",
    );
    const escaping = resolveEnvironment(environment(), { blobAreas: [...NAMED, { ...REDIRECTS, rest: "a)|(?:.*" }] });
    expect(escaping.findings[0]?.message).toContain("a pattern that is no regular expression");
  });
});

describe("files in no named place", () => {
  const INBOX = "inbox/2026/note.txt";

  it("backs up originals under a changed prefix of the media module without an entry in the file", async () => {
    const h = await project({});
    const key = "uploads/m9/plan.pdf";
    await h.store.put(key, encode("a plan"));
    h.app.run(`UPDATE media_items SET "key" = '${key}', "checksum" = NULL WHERE "id" = 'm1'`);
    await h.app.sync();
    const created = await h.run(["backup", "create", "--json"], {
      host: { blobAreas: [REPLICA, { ...ORIGINALS, prefix: "uploads/" }, DELIVERY, DERIVED] },
    });
    expect(created.code, created.stderr).toBe(0);
    expect(await listOf(h, keys.blobs(idOf(created)))).toContain(key);
    expect(created.json).toMatchObject({ manifest: { areas: { originals: "uploads/" } } });
  });

  it("backs them up, reports them in backup, manifest and status, and leaves out the backup location and foreign files", async () => {
    const h = await project({ ...FILE, foreignPrefixes: ["other-system/"] });
    await h.store.put(INBOX, encode("first"));
    await h.store.put("export.csv", encode("a,b"));
    await h.store.put("other-system/data.bin", encode("not ours"));
    await h.store.put("staging/part-1", encode("work"));
    const host = {
      blobAreas: [
        ...NAMED,
        { prefix: "staging/", role: "transient", module: "transfer/default" },
        { prefix: "ledger/", role: "archive", module: "ledger" },
      ],
    };
    await h.store.put("ledger/2026.jsonl", encode("{}"));
    const created = await h.run(["backup", "create", "--json"], { host });
    expect(created.code, created.stderr).toBe(0);
    expect(created.stderr).toContain(
      "warning: 2 file(s) (8 bytes) are in no area that the environment or a module names: the top of the store (1), inbox/ (1); they count as stored content",
    );
    expect(await listOf(h, keys.stored(idOf(created)))).toEqual(["export.csv", INBOX, "ledger/2026.jsonl"]);
    expect(created.json).toMatchObject({
      manifest: {
        stored: {
          count: 3,
          groups: [
            { prefix: "", module: null, count: 1 },
            { prefix: "inbox/", module: null, count: 1 },
            { prefix: "ledger/", module: "ledger", count: 1 },
          ],
        },
      },
      verification: { ok: true, checked: { stored: 3 } },
    });
    const status = await h.run(["status", "--json"], { host });
    expect(status.json).toMatchObject({
      ok: true,
      warnings: [expect.stringContaining("inbox/ (1)")],
      stored: [{ prefix: "" }, { prefix: "inbox/" }, { prefix: "ledger/" }],
    });
    const again = await h.run(["backup", "create", "--json"], { host });
    expect(await listOf(h, keys.stored(idOf(again)))).toEqual(["export.csv", INBOX, "ledger/2026.jsonl"]);
  });

  it("puts back what is gone or changed in a restore, and deletes nothing that came later", async () => {
    const h = await project(null);
    await h.store.put(INBOX, encode("first"));
    await h.store.put("inbox/gone.txt", encode("gone"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.put(INBOX, encode("second version"));
    await h.store.delete("inbox/gone.txt");
    await h.store.put("inbox/later.txt", encode("later"));
    const args = [
      "restore",
      "--backup",
      backup,
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
      "--json",
    ];
    const restored = await h.run(args);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ noop: false, stored: { written: [INBOX, "inbox/gone.txt"], kept: [] } });
    expect([await textOf(h, INBOX), await textOf(h, "inbox/gone.txt"), await textOf(h, "inbox/later.txt")]).toEqual([
      "first",
      "gone",
      "later",
    ]);
    expect(await listOf(h, keys.stored(String(restored.json.safetyBackup)))).toEqual([INBOX, "inbox/later.txt"]);
    expect((await h.run(["restore", "--backup", backup, "--yes", "--json"])).json).toMatchObject({
      noop: true,
      stored: { written: [], kept: [] },
    });
  });

  it("keeps a changed file in a restore without a pre-restore backup, and says so", async () => {
    const h = await project(null);
    await h.store.put(INBOX, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.put(INBOX, encode("second version"));
    h.app.run(`UPDATE pages SET "body" = 'changed' WHERE "id" = 'home'`);
    await h.app.sync();
    const restored = await h.run([
      "restore",
      "--backup",
      backup,
      "--no-safety-backup",
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
      "--json",
    ]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ stored: { written: [], kept: [INBOX] } });
    expect(restored.stderr).toContain(
      `1 stored file(s) changed since backup ${backup} and stay as they are, since no backup holds their present version: ${INBOX}`,
    );
    expect(await textOf(h, INBOX)).toBe("second version");
  });

  it("survives a restore of a backup whose lists do not know the place yet", async () => {
    const h = await project(null);
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    const manifestKey = LOCATION + keys.manifest(backup);
    const { stored, areas, ...earlier } = boundaryCast<Manifest>(
      JSON.parse((await textOf(h, manifestKey)) ?? "{}"),
      "json",
    );
    expect([stored?.count, areas?.delivery]).toEqual([0, PREFIXES.delivery]);
    await h.store.put(manifestKey, encode(JSON.stringify(earlier)));
    await h.store.delete(LOCATION + keys.stored(backup));
    await h.store.put("redirects.json", encode("[]"));
    await h.store.put(`${PREFIXES.delivery}later/index.html`, encode("later page"));
    const host = { blobAreas: [...NAMED, REDIRECTS] };
    expect((await h.run(["backup", "verify", backup, "--json"], { host })).json).toMatchObject({ ok: true });
    const restored = await h.run(
      ["restore", "--backup", backup, "--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"],
      { host },
    );
    expect(restored.code, restored.stderr).toBe(0);
    expect(Reflect.get(Object(restored.json.delivery), "removed")).toEqual([`${PREFIXES.delivery}later/index.html`]);
    expect(await textOf(h, "redirects.json")).toBe("[]");
  });

  it("notices a damaged copy, and prunes copies no backup refers to", async () => {
    const bucket = new MemoryBucket("areas-prune");
    const h = await project(null, memoryStore(bucket));
    await h.store.put(INBOX, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    const [copy] = (await h.store.list(`${LOCATION}stored/`)).map((info) => info.key);
    if (copy === undefined) throw new Error("the backup holds no copy of the stored file");
    await h.store.put(`${LOCATION}stored/inbox/unlisted.txt@0`, encode("unlisted"));
    for (const object of bucket.objects.values()) object.lastModified -= 3 * 24 * 60 * 60 * 1000;
    const pruned = await h.run(["backup", "prune", "--yes", "--json"]);
    expect(pruned.code, pruned.stderr).toBe(0);
    expect(pruned.json.objects).toEqual([`${LOCATION}stored/inbox/unlisted.txt@0`]);
    await h.store.delete(copy);
    const verified = await h.run(["backup", "verify", backup, "--json"]);
    expect(verified.code).toBe(1);
    expect(verified.json).toMatchObject({ verification: { problems: [{ element: INBOX }] } });
  });

  it("warns when the places changed since the newest backup", async () => {
    const h = await project({});
    expect((await h.run(["backup", "create"], { host: { blobAreas: NAMED } })).stderr).toBe("");
    const moved = await h.run(["backup", "create"], {
      host: { blobAreas: [REPLICA, { ...ORIGINALS, prefix: "uploads/" }, DELIVERY, DERIVED] },
    });
    expect(moved.code, moved.stderr).toBe(0);
    expect(moved.stderr).toContain(
      "the places of the files changed: the uploaded files were under media/ and are now under uploads/",
    );
  });

  it("says that a local copy leaves them out", async () => {
    const h = await project(null);
    await h.store.put(INBOX, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    const copied = await h.run([
      "restore",
      "--to",
      "local",
      `${h.root}/copy`,
      "--backup",
      backup,
      "--with-media",
      "--yes",
    ]);
    expect(copied.code, copied.stderr).toBe(0);
    expect(copied.stdout).toContain(
      "the backup also holds 1 file(s) (5 bytes) outside the originals, which a local copy leaves out: inbox/ (1)",
    );
  });

  it("names what it cannot see when the credentials may not list the whole store", async () => {
    const inner = memoryStore(new MemoryBucket("areas-partial"));
    const store = {
      ...inner,
      list: async (prefix: string) => {
        if (prefix === "") throw new StoreError("list the store", { name: "AccessDenied" });
        return inner.list(prefix);
      },
    };
    const h = await project(null, store);
    const created = await h.run(["backup", "create", "--json"]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stderr).toContain(
      "may not list the whole store, so files outside the areas the environment and the modules name are unknown",
    );
    expect(created.json).toMatchObject({ manifest: { blobs: { missingAtBackup: [] } } });
  });

  it("neither deletes nor hides a neighbour whose name begins like a file of a module", async () => {
    const h = await project(null);
    const host = { blobAreas: [...NAMED, REDIRECTS, COPIES] };
    await h.store.put("redirects.json", encode("[]"));
    await h.store.put("copies/site.db", encode("a copy of the database"));
    const backup = idOf(await h.run(["backup", "create", "--json"], { host }));
    expect(await listOf(h, keys.site(backup))).toContain("redirects.json");
    const neighbours = ["copies/site.db.notes", "redirects.json.old-list"];
    for (const key of neighbours) await h.store.put(key, encode("kept by hand"));
    await h.store.put("redirects.json", encode("[1]"));
    const restored = await h.run(
      ["restore", "--backup", backup, "--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"],
      { host },
    );
    expect(restored.code, restored.stderr).toBe(0);
    expect([
      await textOf(h, "redirects.json"),
      ...(await Promise.all(neighbours.map((key) => textOf(h, key)))),
    ]).toEqual(["[]", "kept by hand", "kept by hand"]);
    const again = await h.run(["backup", "create", "--json"], { host });
    expect(await listOf(h, keys.stored(idOf(again)))).toEqual(neighbours);
    expect(again.stderr).toContain("copies/ (1)");
    expect((await h.run(["status", "--json"], { host })).json).toMatchObject({
      warnings: [expect.stringContaining("the top of the store (1), copies/ (1)")],
    });
  });

  it("reads kestrel.environments.json files with and without the prefixes", async () => {
    const h = await project({});
    expect(loadEnvironments(h.root).prod?.app).toMatchObject({ foreignPrefixes: [] });
  });
});

describe("a stored file the store refuses", () => {
  const LOCKED = "inbox/locked.txt";
  const DENIED: unknown = expect.stringContaining("access");
  const UNCOPIED: unknown = expect.stringMatching(
    /^the stored file inbox\/locked\.txt could not be copied, so there is no backup: .*access/,
  );
  const GONE = "inbox/gone.txt";

  async function guardedProject(): Promise<{
    h: Harness;
    deny: (denies: ((call: DeniedCall) => boolean) | null) => void;
  }> {
    let rule: ((call: DeniedCall) => boolean) | null = null;
    const store: ObjectStore = deniedStore(
      memoryStore(new MemoryBucket("areas-denied")),
      (call) => rule?.(call) ?? false,
    );
    const h = await project(null, store);
    await h.store.put(LOCKED, encode("first"));
    await h.store.put(GONE, encode("gone"));
    return { h, deny: (denies) => (rule = denies) };
  }

  const restore = (h: Harness, backup: string): Promise<RunOutcome> =>
    h.run(["restore", "--backup", backup, "--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"]);

  it("ends an ordinary backup with its key, the cause and both ways out", async () => {
    const { h, deny } = await guardedProject();
    deny(({ call, key }) => call === "copy" && key === LOCKED);
    const refused = await h.run(["backup", "create", "--json"]);
    expect(refused.code).toBe(1);
    expect(refused.json).toMatchObject({ code: "stored-file-uncopied", element: LOCKED, message: UNCOPIED });
    expect(refused.stderr).toMatch(/hint: .*read.*app\.foreignPrefixes/);
  });

  it("is named in the pre-restore backup and stays as it is, and the restore goes on", async () => {
    const { h, deny } = await guardedProject();
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.put(LOCKED, encode("second version"));
    await h.store.delete(GONE);
    deny(({ call, key }) => (call === "copy" || call === "get") && key === LOCKED);
    const restored = await restore(h, backup);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ stored: { written: [GONE], kept: [LOCKED], failed: [] } });
    const manifest = boundaryCast<Manifest>(
      JSON.parse((await textOf(h, LOCATION + keys.manifest(String(restored.json.safetyBackup)))) ?? "{}"),
      "json",
    );
    expect(manifest.stored).toMatchObject({ count: 0, unreadable: [{ key: LOCKED }] });
    deny(null);
    expect(await textOf(h, LOCKED)).toBe("second version");
    expect((await h.app.status()).state).toBe("started");
  });

  it("does not leave the app stopped when it cannot be written back", async () => {
    const { h, deny } = await guardedProject();
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.delete(LOCKED);
    await h.store.delete(GONE);
    deny(({ call, target }) => call === "copy" && target === LOCKED);
    const restored = await restore(h, backup);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ stored: { written: [GONE], failed: [{ key: LOCKED, reason: DENIED }] } });
    expect(restored.stderr).toMatch(
      /warning: 1 stored file\(s\) could not be compared or put back.*inbox\/locked\.txt/,
    );
    expect((await h.app.status()).state).toBe("started");
  });

  const recordsOf = async (h: Harness, step: string, state = "done"): Promise<unknown[]> => {
    const found = (await h.store.list(`${LOCATION}runs/`)).filter((info) =>
      info.key.endsWith(`-${step}-${state}.json`),
    );
    return Promise.all(
      found.map(async ({ key }): Promise<unknown> =>
        Reflect.get(Object(JSON.parse((await textOf(h, key)) ?? "{}")), "data"),
      ),
    );
  };
  const recordOf = async (h: Harness, step: string): Promise<unknown> => (await recordsOf(h, step)).at(-1);

  it("keeps a restore from saying that nothing differs when it is the only file and cannot be compared", async () => {
    const { h, deny } = await guardedProject();
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.delete(GONE);
    deny(({ call, key }) => call === "head" && key === GONE);
    const restored = await restore(h, backup);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({
      noop: false,
      promoted: null,
      stored: { written: [], failed: [{ key: GONE, reason: DENIED }] },
    });
    expect(restored.stderr).toMatch(/1 stored file\(s\) could not be compared or put back: inbox\/gone\.txt/);
    expect(await recordOf(h, "restore")).toMatchObject({ noop: false, storedFailed: [{ key: GONE, reason: DENIED }] });
    const told = await h.run(["restore", "--backup", backup, "--yes"]);
    expect(told.code, told.stderr).toBe(0);
    expect(told.stdout).toContain("the database, the originals and the public site are those of the backup");
    expect(told.stdout).not.toMatch(/nothing differs|nothing to do/);
    expect((await h.app.status()).state).toBe("started");
  });

  it("keeps a restore without a pre-restore backup from saying that nothing differs when changed files stay, and names all of them in the journal", async () => {
    const { h } = await guardedProject();
    const changed = Array.from({ length: 7 }, (_, i) => `inbox/changed-${i}.txt`);
    for (const key of changed) await h.store.put(key, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    for (const key of changed) await h.store.put(key, encode("second version"));
    const restored = await h.run([
      "restore",
      "--backup",
      backup,
      "--no-safety-backup",
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
      "--json",
    ]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ noop: false, stored: { written: [], kept: changed } });
    expect(await recordOf(h, "restore")).toMatchObject({ noop: false, storedKept: changed });
    const told = await h.run(["restore", "--backup", backup, "--no-safety-backup", "--yes"]);
    expect(told.code, told.stderr).toBe(0);
    expect(told.stdout).not.toMatch(/nothing differs|nothing to do/);
  });

  it("names in the journal every file a restore leaves out since another system writes there today", async () => {
    const { h } = await guardedProject();
    const foreign = Array.from({ length: 7 }, (_, i) => `drop/${i}.txt`);
    for (const key of foreign) await h.store.put(key, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    for (const key of [...foreign, GONE]) await h.store.delete(key);
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.app = { ...FILE, foreignPrefixes: ["drop/"] };
    });
    const restored = await restore(h, backup);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ stored: { written: [GONE], left: foreign } });
    expect(await recordOf(h, "blobs")).toMatchObject({ storedWritten: 1, storedLeft: foreign });
    expect(await textOf(h, "drop/0.txt")).toBeNull();
    const again = await restore(h, backup);
    expect(again.json, again.stderr).toMatchObject({
      noop: false,
      promoted: null,
      stored: { written: [], left: foreign },
    });
    const told = await h.run(["restore", "--backup", backup, "--yes"]);
    expect(told.code, told.stderr).toBe(0);
    expect(told.stdout).not.toMatch(/nothing differs|nothing to do/);
  });

  it("is marked in backup list for a backup that lacks it, and a restore from that backup says so before it starts", async () => {
    const { h, deny } = await guardedProject();
    const locked = Array.from({ length: 7 }, (_, i) => `inbox/locked-${i}.txt`);
    for (const key of locked) await h.store.put(key, encode("first"));
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.delete(GONE);
    for (const key of locked) await h.store.put(key, encode("second version"));
    deny(({ call, key }) => call === "copy" && locked.includes(key));
    const lacking = String((await restore(h, backup)).json.safetyBackup);
    deny(null);
    expect((await h.run(["backup", "list", "--json"])).json).toMatchObject({
      backups: [
        { id: backup, verified: true, lacksFiles: false },
        { id: lacking, verified: true, lacksFiles: true },
      ],
    });
    const lines = (await h.run(["backup", "list"])).stdout.split("\n");
    expect(lines.find((line) => line.startsWith(backup))).toMatch(/ {2}verified$/);
    expect(lines.find((line) => line.startsWith(lacking))).toContain("  verified, but it lacks stored files");
    const restored = await restore(h, lacking);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.stderr).toContain(
      `warning: backup ${lacking} lacks 7 stored file(s), so the restore does not bring them back: ${locked.slice(0, 5).join(", ")}, …`,
    );
    expect(
      (await recordsOf(h, "restore", "started")).find((data) => Reflect.get(Object(data), "backupId") === lacking),
    ).toMatchObject({ lacks: locked.map((element) => ({ element })) });
  });

  it("is named by backup verify as missing in the pre-restore backup, and so is a store that could not be listed", async () => {
    const { h, deny } = await guardedProject();
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.put(LOCKED, encode("second version"));
    await h.store.delete(GONE);
    deny(({ call, key }) => call === "copy" && key === LOCKED);
    const copied = await restore(h, backup);
    expect(copied.stderr).not.toContain("so there is no backup");
    await h.store.delete(GONE);
    deny(({ call, key }) => call === "list" && key === "");
    const listed = await restore(h, backup);
    deny(null);
    const verify = async (restored: RunOutcome): Promise<RunOutcome> =>
      h.run(["backup", "verify", String(restored.json.safetyBackup), "--json"]);
    const lacksFile = await verify(copied);
    expect(lacksFile.json).toMatchObject({
      ok: true,
      verification: { ok: true, lacks: [{ element: LOCKED, message: DENIED }] },
    });
    expect(lacksFile.stderr).toMatch(/warning: inbox\/locked\.txt: .*not in the backup/);
    expect((await h.run(["backup", "verify", String(copied.json.safetyBackup)])).stdout).toContain(
      ": verified, but it lacks the files named above (",
    );
    const lacksListing = await verify(listed);
    expect(lacksListing.json).toMatchObject({
      ok: true,
      verification: {
        lacks: [
          {
            element: "stored.jsonl",
            message: expect.stringMatching(/^the whole store could not be listed/) as unknown,
          },
        ],
      },
    });
    const manifest = boundaryCast<Manifest>(
      JSON.parse((await textOf(h, LOCATION + keys.manifest(String(listed.json.safetyBackup)))) ?? "{}"),
      "json",
    );
    expect(manifest.stored).toMatchObject({ count: 0, incomplete: DENIED });
    expect((await h.run(["backup", "verify", backup, "--json"])).json).toMatchObject({ verification: { lacks: [] } });
    expect((await h.run(["backup", "verify", backup])).stdout).toContain(": verified (");
  });

  it("does not leave the app stopped when the lists of the pre-restore backup cannot be read again", async () => {
    const { h, deny } = await guardedProject();
    const backup = idOf(await h.run(["backup", "create", "--json"]));
    await h.store.put(LOCKED, encode("second version"));
    await h.store.delete(GONE);
    let reads = 0;
    deny(({ call, key }) => call === "get" && key.endsWith("/stored.jsonl") && !key.includes(backup) && ++reads > 1);
    const restored = await restore(h, backup);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ stored: { written: [GONE], kept: [LOCKED] } });
    expect(restored.stderr).toContain("could not be read again, so no stored file that changed since is replaced");
    expect((await h.app.status()).state).toBe("started");
  });
});
