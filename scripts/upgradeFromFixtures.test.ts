import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { foldName } from "../packages/contracts/src/helpers/user-names.ts";
import type { UpgradeReport } from "../packages/upgrade/src/report.ts";
import type { MigrateReport } from "../packages/upgrade/src/migrate.ts";
import { sanitizeSvg } from "../packages/sanitize-svg/impl.ts";
import {
  bootCurrent,
  cli,
  copyFixture,
  databaseState,
  FIXTURE_VERSIONS,
  fixtureDir,
  hashes,
  MISSING_ORIGINAL_ANSWERS,
  PROJECT,
  query,
  readManifest,
  trigger,
} from "./upgradeFixtureCopy.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

function mediaUrls(html: string): string[] {
  const text = html.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll('\\"', '"');
  return [...text.matchAll(/["'(\s](\/media\/[^"'()\s<>\\]+)/g)].map((m) => m[1]!);
}

describe.each(FIXTURE_VERSIONS)("upgrading the data of %s to this release", (version) => {
  const FIXTURE = fixtureDir(version);
  const manifest = readManifest(version);
  const previousMajor = version.startsWith("5.");
  const work = tempDir("kestrel-upgrade-from-fixture-");
  const copy = { db: join(work, "kestrel.db"), blobs: join(work, "blobs") };
  const { db, blobs } = copy;
  const sidecar = `${db}.instance`;
  const leftoverLock = JSON.stringify({
    host: "stopped-instance",
    pid: 4242,
    startedAt: Date.now() - 60_000,
    heartbeatAt: Date.now(),
    ttlMs: 60_000,
  });
  const missing = Object.values(manifest.media).find((m) => m.id === manifest.missingOriginal)!;
  const migrateArgs = ["migrate", "--root", PROJECT, "--db", db, "--blobs-dir", blobs];

  let fixtureBefore: Record<string, string>;
  let originalsBefore: Record<string, string>;
  let stateBefore: Record<string, unknown>;
  let migratedState: { database: Record<string, unknown>; blobs: Record<string, string> };
  let typesBefore: Map<string, string>;
  let referencesBefore: Array<Record<string, unknown>>;
  let svgsBefore: Map<string, string>;
  let adminHashBefore: string;
  let recoveriesBefore: Array<Record<string, unknown>> | null;

  beforeAll(() => {
    fixtureBefore = hashes(FIXTURE);
    copyFixture(version, work);
    originalsBefore = hashes(blobs);
    stateBefore = databaseState(db);
    typesBefore = new Map(
      query(db, "SELECT id, contentType FROM media_items").map((r) => [String(r.id), String(r.contentType)]),
    );
    referencesBefore = query(db, "SELECT * FROM references_index ORDER BY id");
    svgsBefore = new Map(
      query(db, "SELECT id, key FROM media_items WHERE contentType = 'image/svg+xml'").map((r) => [
        String(r.id),
        readFileSync(join(blobs, String(r.key)), "utf8"),
      ]),
    );
    adminHashBefore = String(
      query(db, "SELECT passwordHash FROM authn_users WHERE username = 'admin'")[0]?.passwordHash,
    );
    recoveriesBefore =
      query(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'authn_recoveries'").length === 0
        ? null
        : query(db, "SELECT * FROM authn_recoveries ORDER BY id");
    writeFileSync(sidecar, leftoverLock);
  });

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  const expectSlotsAndCounts = (): void => {
    const slots = query(db, "SELECT slot FROM images_variants").map((r) => r.slot);
    expect(slots.every((slot) => typeof slot === "string")).toBe(true);
    expect(new Set(slots).size).toBe(slots.length);
    const duplicates = manifest.duplicatedVariant;
    if (duplicates !== undefined)
      expect(
        query(
          db,
          `SELECT COUNT(*) AS n FROM images_variants WHERE mediaId = '${duplicates.mediaId}' AND size = '${duplicates.size}'`,
        ),
      ).toEqual([{ n: 1 }]);
    for (const [table, count] of Object.entries(manifest.collections)) {
      const expected =
        table === "images_variants" && duplicates !== undefined
          ? count - (duplicates.rows - 1)
          : table === "kestrel_storage_versions"
            ? count + 1
            : count;
      expect(query(db, `SELECT COUNT(*) AS n FROM "${table}"`), table).toEqual([{ n: expected }]);
    }
  };

  it.runIf(previousMajor)(
    "converts a copy with kestrel upgrade migrate once the missing original is answered, past the lock file of the stopped instance",
    async () => {
      const unanswered = await cli([...migrateArgs, "--json"]);
      expect(unanswered.code).toBe(2);
      expect(unanswered.errors).toContain(manifest.missingOriginal);
      expect(unanswered.errors).toContain("nothing was converted");
      expect(hashes(blobs)).toEqual(originalsBefore);
      const answers = join(work, "answers.json");
      writeFileSync(answers, JSON.stringify(MISSING_ORIGINAL_ANSWERS));
      const run = await cli([...migrateArgs, "--answers", answers, "--json"]);
      expect(run.code, run.errors).toBe(0);
      const report = boundaryCast<MigrateReport>(JSON.parse(run.out), "json");
      expect(report.modules.map((m) => [m.module, m.state])).toEqual([
        ["authn/multi", "migrated"],
        ["media/default", "migrated"],
        ["images/default", "migrated"],
      ]);
      expect(svgsBefore.size).toBeGreaterThan(0);
      const layout = report.modules.flatMap((m) => m.migrations).find((m) => m.id === "media-default:id-key-layout");
      expect(layout?.outcome?.counts).toMatchObject({ svgSanitized: svgsBefore.size, svgDemoted: 0 });
      for (const [id, original] of svgsBefore) {
        expect(layout?.outcome?.notes.filter((n) => n.item === id)).toEqual([]);
        const [row] = query(db, `SELECT key, contentType, svgSanitized FROM media_items WHERE id = '${id}'`);
        expect(row).toMatchObject({ contentType: "image/svg+xml", svgSanitized: 1 });
        expect(String(row?.key)).toMatch(/\.svg$/);
        expect(readFileSync(join(blobs, String(row?.key)), "utf8"), `${id} holds the sanitized SVG`).toBe(
          sanitizeSvg(original),
        );
      }
      expect(query(db, "SELECT id FROM media_items ORDER BY id").map((r) => r.id)).toEqual(
        [...typesBefore.keys()].sort(),
      );
      expect(query(db, "SELECT * FROM references_index ORDER BY id")).toEqual(referencesBefore);
      expect(run.errors).toContain(".instance exists");
      expect(readFileSync(sidecar, "utf8")).toBe(leftoverLock);

      const after = hashes(blobs);
      for (const [path, sha] of Object.entries(originalsBefore))
        expect(after[path], `${path} is left as it was`).toBe(sha);
      for (const row of query(db, "SELECT id, key, checksum, location FROM media_items")) {
        expect(String(row.key)).toMatch(new RegExp(`^media/${String(row.id)}/[^/]+$`));
        if (row.id === manifest.missingOriginal) continue;
        expect(after[String(row.key)], `the copy at ${String(row.key)} has the item's checksum`).toBe(row.checksum);
        expect(row.location).not.toBeNull();
      }
      expectSlotsAndCounts();
      migratedState = { database: databaseState(db), blobs: after };
    },
  );

  it.runIf(!previousMajor)(
    "reports with kestrel upgrade data the accounts of an unconverted copy as the one storage shape to convert before the first start of 7.0.0",
    async () => {
      const run = await cli(["data", "--root", PROJECT, "--db", db, "--json"]);
      expect(run.code, run.errors).toBe(1);
      const report = boundaryCast<UpgradeReport>(JSON.parse(run.out), "json");
      const errors = report.findings.filter((f) => f.severity === "error");
      expect(errors.map((f) => [f.id, f.rule])).toEqual([["data/storage-shape:authn/multi", "data/storage-shape"]]);
      expect(errors[0]?.message).toContain("authn-multi:username-key");
      expect(errors[0]?.suggestion).toContain("before the first start of 7.0.0 or later");
      expect(databaseState(db)).toEqual(stateBefore);
    },
  );

  it.runIf(!previousMajor)(
    "converts only the account names of a copy with kestrel upgrade migrate, past the lock file of the stopped instance",
    async () => {
      const plan = await cli([...migrateArgs, "--plan", "--json"]);
      expect(plan.code, plan.errors).toBe(1);
      expect(
        boundaryCast<MigrateReport>(JSON.parse(plan.out), "json").modules.map((m) => [
          m.module,
          m.state,
          m.migrations.length,
        ]),
      ).toEqual([
        ["authn/multi", "pending", 1],
        ["media/default", "current", 0],
        ["images/default", "current", 0],
      ]);
      const run = await cli([...migrateArgs, "--json"]);
      expect(run.code, run.errors).toBe(0);
      expect(
        boundaryCast<MigrateReport>(JSON.parse(run.out), "json").modules.map((m) => [
          m.module,
          m.state,
          m.migrations.length,
        ]),
      ).toEqual([
        ["authn/multi", "migrated", 1],
        ["media/default", "current", 0],
        ["images/default", "current", 0],
      ]);
      expect(readFileSync(sidecar, "utf8")).toBe(leftoverLock);
      const { authn_users: usersAfter, kestrel_storage_versions: versionsAfter, ...restAfter } = databaseState(db);
      const { authn_users: usersBefore, kestrel_storage_versions: versionsBefore, ...restBefore } = stateBefore;
      expect(restAfter).toEqual(restBefore);
      const rowsOf = (rows: unknown): Array<Record<string, unknown>> =>
        boundaryCast<Array<Record<string, unknown>>>(rows, "json");
      expect(rowsOf(usersAfter)).toEqual(
        rowsOf(usersBefore).map((row) => ({ ...row, usernameKey: foldName(String(row.username)) })),
      );
      expect(rowsOf(versionsAfter).filter((row) => row.module !== "authn/multi")).toEqual(rowsOf(versionsBefore));
      expect(hashes(blobs)).toEqual(originalsBefore);
      for (const row of query(db, "SELECT id, key FROM media_items"))
        expect(String(row.key)).toMatch(new RegExp(`^media/${String(row.id)}/[^/]+$`));
      expectSlotsAndCounts();
      migratedState = { database: databaseState(db), blobs: hashes(blobs) };
    },
  );

  it("finds nothing to plan or write on a second run", async () => {
    const plan = await cli([...migrateArgs, "--plan", "--json"]);
    expect(plan.code).toBe(0);
    expect(
      boundaryCast<MigrateReport>(JSON.parse(plan.out), "json").modules.map((m) => [
        m.module,
        m.state,
        m.migrations.length,
      ]),
    ).toEqual([
      ["authn/multi", "current", 0],
      ["media/default", "current", 0],
      ["images/default", "current", 0],
    ]);
    const again = await cli([...migrateArgs, "--json"]);
    expect(again.code).toBe(0);
    expect(
      boundaryCast<MigrateReport>(JSON.parse(again.out), "json").modules.every(
        (m) => m.state === "current" && m.migrations.length === 0,
      ),
    ).toBe(true);
    expect({ database: databaseState(db), blobs: hashes(blobs) }).toEqual(migratedState);
  });

  it("leaves kestrel upgrade data with no error on the converted copy", async () => {
    const run = await cli(["data", "--root", PROJECT, "--db", db, "--json"]);
    expect(run.code, run.errors).toBe(0);
    const report = boundaryCast<UpgradeReport>(JSON.parse(run.out), "json");
    expect(report.summary.error).toBe(0);
    expect(report.findings.filter((f) => f.severity === "error")).toEqual([]);
  });

  it("boots this release on the converted copy, serves every media URL of the exported pages and reports only the old keys as orphaned", async () => {
    rmSync(sidecar);
    const { kestrel, base } = await bootCurrent(copy, manifest);
    try {
      const reconcile = await kestrel.run("reconcileForUpgradeCheck", { trigger, payload: {} });
      expect(reconcile.status).toBe(200);
      const legacyKeys = previousMajor
        ? Object.values(manifest.media)
            .filter((m) => m.id !== manifest.missingOriginal)
            .map((m) => m.key)
            .sort()
        : [];
      expect(reconcile.result).toEqual({
        blobsWithoutRow: [],
        rowsWithoutBlob: [`media/${missing.id}/${missing.filename}`],
        legacyKeys,
      });

      const synced = await kestrel.run("syncPublicMedia", { trigger, payload: {} });
      expect(synced.status).toBe(200);
      const login = await kestrel.run("login", {
        trigger,
        payload: { username: "admin", password: manifest.password.admin },
      });
      const headers = { authorization: `Bearer ${boundaryCast<{ token: string }>(login.result, "json").token}` };
      const published = await kestrel.run("publishAllPages", { trigger, headers, payload: {} });
      expect(published.status).toBe(200);
      expect(published.result).toMatchObject({ errors: 0 });

      const pages = Object.keys(hashes(join(blobs, "site"))).filter((path) => path.endsWith(".html"));
      expect(pages.length).toBeGreaterThanOrEqual(4);
      const urls = [
        ...new Set(pages.flatMap((page) => mediaUrls(readFileSync(join(blobs, "site", page), "utf8")))),
      ].sort();
      expect(urls.some((url) => url.includes("/variants/"))).toBe(true);
      expect(urls.some((url) => !url.includes("/variants/"))).toBe(true);
      expect(
        urls.filter(
          (url) => [...svgsBefore.keys()].some((id) => url.startsWith(`/media/${id}/`)) && !url.includes("/variants/"),
        ).length,
      ).toBeGreaterThan(0);
      for (const url of urls) {
        const response = await fetch(`${base}${url}`);
        expect(response.status, url).toBe(200);
        const body = new TextDecoder().decode(await response.arrayBuffer());
        const type = response.headers.get("content-type") ?? "";
        const id = url.split("/")[2] ?? "";
        const svg = svgsBefore.get(id);
        if (url.includes("/variants/")) expect(type, url).toMatch(/^image\//);
        else if (svg !== undefined) {
          expect(type.split(";")[0], `${url} is a ${version} SVG and stays an image`).toBe("image/svg+xml");
          expect(body, url).toBe(sanitizeSvg(svg));
        } else expect(type.split(";")[0], url).toBe(typesBefore.get(id));
      }
    } finally {
      await kestrel.stop();
    }
    const adminHash = String(
      query(db, "SELECT passwordHash FROM authn_users WHERE username = 'admin'")[0]?.passwordHash,
    );
    expect(
      adminHash.split("$")[0],
      `the admin signed in with the stored ${adminHashBefore.split("$")[0]} hash, and holds a scrypt2 one after it`,
    ).toBe("scrypt2");
    if (manifest.config.modules?.["kestrel-authn-multi"]?.hashFormat === "scrypt2")
      expect(adminHash).toMatch(/^scrypt2\$/);
    if (recoveriesBefore !== null)
      expect(query(db, "SELECT * FROM authn_recoveries ORDER BY id")).toEqual(
        recoveriesBefore.map((row) => ({ ...row, userId: null, eventId: null, announced: null })),
      );
    const users = query(db, "SELECT username, usernameKey FROM authn_users ORDER BY username");
    expect(users.length, `the ${version} accounts`).toBeGreaterThanOrEqual(2);
    for (const user of users)
      expect(user.usernameKey, `the folded name of ${String(user.username)}, filled in at the first start`).toBe(
        foldName(String(user.username)),
      );
  }, 60_000);

  it("names as site media leftovers only the 5.x export copies media.syncPublic left next to its own copies", async () => {
    const project = join(work, "project");
    mkdirSync(project);
    copyFileSync(join(PROJECT, "package.json"), join(project, "package.json"));
    symlinkSync(join(PROJECT, "node_modules"), join(project, "node_modules"), "dir");
    const modules = [
      { use: "@michaelthielemann/kestrel-blobstore-filesystem", config: { root: blobs } },
      { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: db } },
      { use: "@michaelthielemann/kestrel-delivery-static", config: { types: { pages: {} }, prefix: "site/" } },
    ];
    writeFileSync(join(project, "kestrel.config.ts"), `export default ${JSON.stringify({ modules, triggers: [] })};\n`);
    const ids = new Set(Object.values(manifest.media).map((m) => m.id));
    expect(readdirSync(join(blobs, "site", "media")).filter((name) => ids.has(name)).length).toBeGreaterThan(0);
    const run = await cli(["data", "--root", project, "--db", db, "--json"]);
    expect(run.code, run.errors).toBe(0);
    const report = boundaryCast<UpgradeReport>(JSON.parse(run.out), "json");
    const leftovers = report.findings.filter((f) => f.rule === "data/site-media-leftovers");
    if (!previousMajor) {
      expect(leftovers).toEqual([]);
      return;
    }
    expect(leftovers).toHaveLength(1);
    expect(leftovers[0]?.message).toContain("4 entries");
    expect(leftovers[0]?.message).toContain("gallery/, logo.png, logo.png.small.webp, mark.svg");
    for (const id of ids) expect(leftovers[0]?.message).not.toContain(id);
  });

  it(`never changes the fixture the copy was taken from, so the backup before the conversion stays in the ${version} format`, () => {
    expect(hashes(FIXTURE)).toEqual(fixtureBefore);
  });
});
