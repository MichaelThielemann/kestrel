import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createBlobstoreFilesystem } from "../packages/blobstore-filesystem/impl.ts";
import { restoreFromBlobs } from "../packages/replication-sqlite/impl.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { isErr } from "../packages/core/src/result.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATOR = join(ROOT, "scripts", "seed-upgrade-fixture.mjs");
const FIXTURES = join(ROOT, "fixtures", "upgrade");

interface MediaEntry {
  id: string;
  key: string;
  folder: string;
  filename: string;
}

interface Manifest {
  version: string;
  password: { admin: string; editor: string };
  packages: Record<string, string>;
  media: Record<string, MediaEntry>;
  missingOriginal: string;
  duplicatedVariant?: { mediaId: string; size: string; rows: number };
  pages: Record<string, string>;
  movedPage?: string;
  imageSizes: string[];
  config: {
    images: {
      sizes: Array<{ name: string; width: number; height: number; fit: string; format: string; quality: number }>;
    };
    httpTriggers: boolean;
    triggers: string;
  };
  collections: Record<string, number>;
  backup: { key: string; versions: string[] };
  blobs: string[];
}

interface MediaRow {
  id: string;
  filename: string;
  folder: string;
  key: string;
  status: string;
  checksum: string;
}

interface Expectations {
  keyOf: (row: MediaRow) => string;
  families: Array<[string, RegExp]>;
  backupVersions: number;
  replica: { segments: number; lineages: number };
  duplicatedVariant: boolean;
  areas: string[];
  maxBytes: number;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BACKUP_VERSION = /^backups\/kestrel\.db\.[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z$/;

const EXPECTATIONS: Record<string, Expectations> = {
  "5.8.1": {
    keyOf: (row) => (row.folder === "" ? `media/${row.filename}` : `media/${row.folder}/${row.filename}`),
    families: [
      ["original", /^media\/(?:[^/]+\/)*[^/]+\.(?:png|pdf|svg)$/],
      ["nested original", /^media\/gallery\/2026\/summer\/beach\.png$/],
      ["variant", /^media-variants\/[0-9a-f-]{36}\/(?:thumb|small)\.webp$/],
      ["variant in the original format", /^media-variants\/[0-9a-f-]{36}\/wide\.png$/],
      ["rendered page", /^site\/(?:[a-z-]+\/)?index\.html$/],
      ["rendered page, second language", /^site\/en\/index\.html$/],
      ["llms.txt", /^site\/llms\.txt$/],
      ["llms-full.txt", /^site\/llms-full\.txt$/],
      ["redirect rules", /^site\/redirects\.json$/],
      ["exported media original", /^site\/media\/(?:[^/]+\/)*[^/]+\.(?:png|pdf|svg)$/],
      ["exported media original in a nested folder", /^site\/media\/gallery\/2026\/summer\/beach\.png$/],
      ["exported media variant", /^site\/media\/(?:[^/]+\/)*[^/]+\.(?:thumb|small)\.webp$/],
      ["exported media variant in the original format", /^site\/media\/(?:[^/]+\/)*[^/]+\.wide\.png$/],
      ["backup", /^backups\/kestrel\.db$/],
      ["backup version", BACKUP_VERSION],
      ["replica snapshot", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z\/snapshot\.db$/],
      ["replica segment", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z\/wal\/[0-9]{6}-[0-9]{6}-[0-9]{8}T[0-9]{6}Z\.wal$/],
    ],
    backupVersions: 2,
    replica: { segments: 3, lineages: 2 },
    duplicatedVariant: true,
    areas: ["media", "media-variants", "site", "replica", "backups"],
    maxBytes: 2_000_000,
  },
  "6.0.1": {
    keyOf: (row) => `media/${row.id}/${row.filename}`,
    families: [
      ["original", new RegExp(`^media/${UUID}/[^/]+\\.(?:png|pdf|svg)$`)],
      ["variant", new RegExp(`^media-variants/${UUID}/(?:thumb|small)\\.webp$`)],
      ["variant in the original format", new RegExp(`^media-variants/${UUID}/wide\\.png$`)],
      ["public copy of an original", new RegExp(`^site/media/${UUID}/[^/]+\\.(?:png|pdf|svg)$`)],
      ["public copy of a variant", new RegExp(`^site/media/${UUID}/variants/(?:thumb|small)\\.webp$`)],
      ["public copy of a variant in the original format", new RegExp(`^site/media/${UUID}/variants/wide\\.png$`)],
      ["rendered page", /^site\/(?:[a-z-]+\/)?index\.html$/],
      ["rendered child page", /^site\/about\/geschichte\/index\.html$/],
      ["rendered page, second language", /^site\/en\/index\.html$/],
      ["llms.txt", /^site\/llms\.txt$/],
      ["llms-full.txt", /^site\/llms-full\.txt$/],
      ["sitemap.xml", /^site\/sitemap\.xml$/],
      ["robots.txt", /^site\/robots\.txt$/],
      ["redirect rules", /^site\/redirects\.json$/],
      ["backup", /^backups\/kestrel\.db$/],
      ["backup version", BACKUP_VERSION],
      ["replica snapshot", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/snapshot\.db$/],
      [
        "replica segment",
        /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/wal\/[0-9]{6}-[0-9]{6}-[0-9]{8}T[0-9]{6}Z\.wal$/,
      ],
      ["sealed replica generation", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/sealed\.json$/],
    ],
    backupVersions: 1,
    replica: { segments: 2, lineages: 1 },
    duplicatedVariant: false,
    areas: ["media", "media-variants", "site", "replica", "backups"],
    maxBytes: 2_000_000,
  },
  "6.1.0": {
    keyOf: (row) => `media/${row.id}/${row.filename}`,
    families: [
      ["original", new RegExp(`^media/${UUID}/[^/]+\\.(?:png|pdf|svg)$`)],
      ["variant", new RegExp(`^media-variants/${UUID}/(?:thumb|small)\\.webp$`)],
      ["variant in the original format", new RegExp(`^media-variants/${UUID}/wide\\.png$`)],
      ["public copy of an original", new RegExp(`^site/media/${UUID}/[^/]+\\.(?:png|pdf|svg)$`)],
      ["public copy of a variant", new RegExp(`^site/media/${UUID}/variants/(?:thumb|small)\\.webp$`)],
      ["public copy of a variant in the original format", new RegExp(`^site/media/${UUID}/variants/wide\\.png$`)],
      ["rendered page", /^site\/(?:[a-z-]+\/)?index\.html$/],
      ["rendered child page", /^site\/about\/geschichte\/index\.html$/],
      ["rendered page, second language", /^site\/en\/index\.html$/],
      ["precompressed page", /^site\/(?:[a-z-]+\/)*index\.html\.gz$/],
      ["llms.txt", /^site\/llms\.txt$/],
      ["llms-full.txt", /^site\/llms-full\.txt$/],
      ["precompressed llms-full.txt", /^site\/llms-full\.txt\.gz$/],
      ["sitemap.xml", /^site\/sitemap\.xml$/],
      ["precompressed sitemap.xml", /^site\/sitemap\.xml\.gz$/],
      ["robots.txt", /^site\/robots\.txt$/],
      ["redirect rules", /^site\/redirects\.json$/],
      ["backup", /^backups\/kestrel\.db$/],
      ["backup version", BACKUP_VERSION],
      ["backup checksum", /^backups\/kestrel\.db-sha256$/],
      [
        "backup version checksum",
        /^backups\/kestrel\.db-sha256\.[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z$/,
      ],
      ["replica snapshot", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/snapshot\.db$/],
      ["replica snapshot checksum", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/snapshot\.db\.sha256$/],
      [
        "replica segment",
        /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/wal\/[0-9]{6}-[0-9]{6}-[0-9]{8}T[0-9]{6}Z\.wal$/,
      ],
      [
        "replica segment checksum",
        /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/wal\/[0-9]{6}-[0-9]{6}-[0-9]{8}T[0-9]{6}Z\.wal\.sha256$/,
      ],
      ["sealed replica generation", /^replica\/gen\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]+\/sealed\.json$/],
      ["part of a finished transfer export", new RegExp(`^transfer/uploads/${UUID}/${UUID}/0-${UUID}$`)],
      ["media file staged by a transfer import", new RegExp(`^transfer/jobs/${UUID}/files/[0-9]+/0$`)],
    ],
    backupVersions: 1,
    replica: { segments: 2, lineages: 1 },
    duplicatedVariant: false,
    areas: ["media", "media-variants", "site", "replica", "backups", "transfer"],
    maxBytes: 2_500_000,
  },
};

const VERSIONS = Object.keys(EXPECTATIONS);
const scratch: string[] = [];
const opened: DatabaseSync[] = [];

afterAll(() => {
  for (const handle of opened) handle.close();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? tree(join(dir, entry.name), base) : [join(dir, entry.name).slice(base.length + 1)],
  );
}

function tablesIn(file: DatabaseSync): string[] {
  return boundaryCast<Array<{ name: string }>>(
    file
      .prepare("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' order by name")
      .all(),
    "host",
  ).map((row) => row.name);
}

function count(file: DatabaseSync, table: string): number {
  return boundaryCast<{ n: number }>(file.prepare(`select count(*) as n from "${table}"`).get(), "host").n;
}

describe("the upgrade fixture generator", () => {
  it("has a seed for every fixture directory and keeps 5.8.1 as its default version", async () => {
    const generator = boundaryCast<{ DEFAULT_VERSION: string; VERSIONS: readonly string[] }>(
      await import(pathToFileURL(GENERATOR).href),
      "host",
    );
    expect(generator.DEFAULT_VERSION).toBe("5.8.1");
    const directories = readdirSync(FIXTURES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect([...generator.VERSIONS].sort()).toEqual(directories);
    expect(directories).toEqual([...VERSIONS].sort());
  });

  it("removes its work directory when the run fails", () => {
    const sandbox = tempDir("kestrel-fixture-cleanup-");
    scratch.push(sandbox);
    const work = join(sandbox, "tmp");
    mkdirSync(work);
    const run = spawnSync(process.execPath, [GENERATOR, "--out", join(sandbox, "out")], {
      env: {
        ...process.env,
        TMPDIR: work,
        npm_config_registry: "http://127.0.0.1:9/",
        npm_config_fetch_retries: "0",
        npm_config_fetch_retry_mintimeout: "100",
        npm_config_fetch_retry_maxtimeout: "100",
      },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("seed-upgrade-fixture:");
    expect(readdirSync(work).filter((entry) => entry.startsWith("kestrel-upgrade-fixture-"))).toEqual([]);
  }, 60_000);

  it("refuses a version it has no seed for before it creates a work directory", () => {
    const sandbox = tempDir("kestrel-fixture-version-");
    scratch.push(sandbox);
    const run = spawnSync(process.execPath, [GENERATOR, "--version", "4.0.0", "--out", join(sandbox, "out")], {
      env: { ...process.env, TMPDIR: sandbox },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no seed for version 4.0.0; known: 5.8.1, 6.0.1, 6.1.0");
    expect(readdirSync(sandbox)).toEqual([]);
  });

  it("reports an unknown argument when started through a symlinked path", () => {
    const sandbox = tempDir("kestrel-fixture-link-");
    scratch.push(sandbox);
    const link = join(sandbox, "scripts");
    symlinkSync(dirname(GENERATOR), link);
    const run = spawnSync(process.execPath, [join(link, "seed-upgrade-fixture.mjs"), "--bogus"], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("unknown argument --bogus");
  });

  it("can be imported by a process whose entry path does not exist", () => {
    const run = spawnSync(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(pathToFileURL(GENERATOR).href)}).then((m) => console.log(m.DEFAULT_VERSION))`,
        "no-such-entry",
      ],
      { encoding: "utf8" },
    );
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe("5.8.1");
  });

  it("is protected from line-ending conversion on checkout", () => {
    expect(readFileSync(join(ROOT, ".gitattributes"), "utf8").split("\n")).toContain("fixtures/** -text");
  });
});

describe.each(VERSIONS)("the %s upgrade fixture", (version) => {
  const expected = EXPECTATIONS[version]!;
  const FIXTURE = join(FIXTURES, version);
  const BLOBS = join(FIXTURE, "blobs");
  const manifest = boundaryCast<Manifest>(JSON.parse(readFileSync(join(FIXTURE, "manifest.json"), "utf8")), "json");
  const dir = tempDir("kestrel-fixture-db-");
  scratch.push(dir);
  copyFileSync(join(FIXTURE, "kestrel.db"), join(dir, "kestrel.db"));
  const db = new DatabaseSync(join(dir, "kestrel.db"), { readOnly: true });
  opened.push(db);
  const rows = <T>(sql: string, ...params: Array<string | number>): T[] =>
    boundaryCast<T[]>(db.prepare(sql).all(...params), "host");
  const keys = (prefix: string): string[] => manifest.blobs.filter((key) => key.startsWith(prefix));

  describe("provenance", () => {
    it("is generated from the published packages of exactly its release", () => {
      expect(manifest.version).toBe(version);
      const kestrelPackages = Object.entries(manifest.packages).filter(([name]) =>
        name.startsWith("@michaelthielemann/"),
      );
      expect(kestrelPackages.length).toBeGreaterThan(20);
      for (const [name, pinned] of kestrelPackages) expect(pinned, name).toBe(version);
    });

    it("ships the database as one self-contained file", () => {
      expect(existsSync(join(FIXTURE, "kestrel.db"))).toBe(true);
      expect(existsSync(join(FIXTURE, "kestrel.db-wal"))).toBe(false);
      expect(existsSync(join(FIXTURE, "kestrel.db-shm"))).toBe(false);
      expect(rows<{ integrity_check: string }>("pragma integrity_check")).toEqual([{ integrity_check: "ok" }]);
    });

    it("stays small and holds no file the generator does not list", () => {
      const files = tree(FIXTURE);
      expect(
        files
          .filter((file) => file.startsWith("blobs/"))
          .map((file) => file.slice("blobs/".length))
          .sort(),
      ).toEqual([...manifest.blobs].sort());
      const bytes = files.reduce((sum, file) => sum + statSync(join(FIXTURE, file)).size, 0);
      expect(bytes).toBeLessThan(expected.maxBytes);
      for (const file of files.filter((name) => name.startsWith("blobs/media/") && /\.(png|pdf|svg)$/.test(name)))
        expect(statSync(join(FIXTURE, file)).size).toBeLessThan(64 * 1024);
    });

    it("documents the demo credentials of its synthetic users", () => {
      expect(manifest.password).toEqual({ admin: "kestrel-demo", editor: "fixture-editor-pw" });
      const users = rows<{ username: string }>("select username from authn_users order by username").map(
        (row) => row.username,
      );
      expect(users).toEqual(["admin", "fixture-editor"]);
    });
  });

  describe("database", () => {
    it("has exactly the collections and row counts the generator recorded", () => {
      expect(tablesIn(db)).toEqual(Object.keys(manifest.collections).sort());
      for (const [table, n] of Object.entries(manifest.collections)) expect(count(db, table), table).toBe(n);
      expect(manifest.collections["media_items"]).toBeGreaterThanOrEqual(7);
      expect(manifest.collections["pages"]).toBeGreaterThanOrEqual(4);
    });

    it("keeps the same filename in two folders as two items with their own blobs", () => {
      const same = rows<MediaRow>("select * from media_items where filename = ?", "photo.png");
      expect(same).toHaveLength(2);
      expect(new Set(same.map((row) => row.folder)).size).toBe(2);
      expect(new Set(same.map((row) => row.key)).size).toBe(2);
      expect(new Set(same.map((row) => row.checksum)).size).toBe(2);
      for (const row of same) expect(existsSync(join(BLOBS, row.key)), row.key).toBe(true);
    });

    it("nests folders and keeps an empty one", () => {
      const folders = rows<{ path: string }>("select path from media_folders order by path").map((row) => row.path);
      expect(folders).toContain("gallery/2026/summer");
      expect(folders).toContain("archive");
      expect(rows<MediaRow>("select * from media_items where folder = ?", "archive")).toHaveLength(0);
      expect(rows<MediaRow>("select * from media_items where folder = ?", "gallery/2026/summer")).toHaveLength(1);
    });

    it("holds one ready item whose original is gone and no other", () => {
      const lost = rows<MediaRow>("select * from media_items").filter((row) => !existsSync(join(BLOBS, row.key)));
      expect(lost.map((row) => row.id)).toEqual([manifest.missingOriginal]);
      expect(lost[0]?.status).toBe("ready");
    });

    it("stores every item under the key layout of its release", () => {
      for (const row of rows<MediaRow>("select * from media_items")) expect(row.key).toBe(expected.keyOf(row));
    });

    it("records the sha256 of every original that is present", () => {
      const present = rows<MediaRow>("select * from media_items").filter((row) => existsSync(join(BLOBS, row.key)));
      expect(present.length).toBeGreaterThanOrEqual(6);
      for (const row of present)
        expect(
          createHash("sha256")
            .update(readFileSync(join(BLOBS, row.key)))
            .digest("hex"),
          row.key,
        ).toBe(row.checksum);
    });

    it("has variants in three sizes whose files exist", () => {
      const variants = rows<{ size: string; key: string }>("select size, key from images_variants");
      expect([...new Set(variants.map((row) => row.size))].sort()).toEqual([...manifest.imageSizes].sort());
      expect(manifest.imageSizes).toHaveLength(3);
      for (const row of variants) expect(existsSync(join(BLOBS, row.key)), row.key).toBe(true);
    });

    it("records the image sizes and trigger setup the instance booted with", () => {
      expect(manifest.config.httpTriggers).toBe(false);
      expect(manifest.config.triggers).toBe("event-only");
      const specs = new Map(
        manifest.config.images.sizes.map((size) => [
          size.name,
          `${size.width}x${size.height}:${size.fit}:${size.format}:${size.quality}`,
        ]),
      );
      expect([...specs.keys()].sort()).toEqual([...manifest.imageSizes].sort());
      const stored = rows<{ size: string; spec: string }>("select distinct size, spec from images_variants");
      expect(stored).toHaveLength(specs.size);
      for (const row of stored) expect(row.spec, row.size).toBe(specs.get(row.size));
    });

    it("has duplicate variant rows for one medium and size only where its release allowed them", () => {
      const duplicated = rows<{ mediaId: string; size: string; n: number }>(
        "select mediaId, size, count(*) as n from images_variants group by mediaId, size having n > 1",
      );
      const { duplicatedVariant } = manifest;
      expect(duplicatedVariant !== undefined, "manifest.duplicatedVariant").toBe(expected.duplicatedVariant);
      expect(duplicated).toEqual(
        duplicatedVariant === undefined
          ? []
          : [{ mediaId: duplicatedVariant.mediaId, size: duplicatedVariant.size, n: duplicatedVariant.rows }],
      );
    });

    it("has revisions whose snapshots refer to media", () => {
      const mediaIds = new Set(rows<{ id: string }>("select id from media_items").map((row) => row.id));
      const withMedia = rows<{ snapshot: string }>(
        "select snapshot from revisions_entries where snapshot is not null",
      ).filter((row) => [...mediaIds].some((id) => row.snapshot.includes(id)));
      expect(withMedia.length).toBeGreaterThanOrEqual(3);
      expect(rows<{ label: string }>("select label from revisions_entries where label is not null")).toHaveLength(1);
    });

    it("has a published and a draft page in two languages", () => {
      const statuses = rows<{ status__de: string | null; status__en: string | null }>(
        "select status__de, status__en from pages",
      );
      expect(statuses.some((row) => row.status__de === "published")).toBe(true);
      expect(statuses.some((row) => row.status__de === "draft")).toBe(true);
      expect(statuses.some((row) => row.status__en === "published")).toBe(true);
    });
  });

  describe("blob tree", () => {
    it("covers every key family an instance of its release writes", () => {
      for (const [label, pattern] of expected.families)
        expect(
          keys("").some((key) => pattern.test(key)),
          label,
        ).toBe(true);
    });

    it("holds no other key family", () => {
      for (const key of keys("")) expect(expected.areas.includes(key.split("/")[0] ?? ""), key).toBe(true);
    });

    it("holds a backup of the database and the versions the generator recorded", () => {
      const database = readFileSync(join(FIXTURE, "kestrel.db"));
      expect(readFileSync(join(BLOBS, ...manifest.backup.key.split("/"))).equals(database)).toBe(true);
      const versions = keys(`${manifest.backup.key}.`);
      expect(versions.sort()).toEqual([...manifest.backup.versions].sort());
      expect(versions.length).toBeGreaterThanOrEqual(expected.backupVersions);
      for (const key of versions) expect(readFileSync(join(BLOBS, key)).equals(database), key).toBe(true);
    });
  });

  describe("replica", () => {
    it("consists of one snapshot and the write-ahead-log segments of its release", () => {
      const replica = keys("replica/").filter((key) => key.endsWith(".wal") || key.endsWith("snapshot.db"));
      expect(replica.filter((key) => key.endsWith("snapshot.db"))).toHaveLength(1);
      const segments = replica
        .filter((key) => key.endsWith(".wal"))
        .map((key) => /\/(\d{6})-(\d{6})-/.exec(key)?.slice(1, 3));
      expect(segments.length).toBeGreaterThanOrEqual(expected.replica.segments);
      expect(new Set(segments.map((segment) => segment?.[0])).size).toBeGreaterThanOrEqual(expected.replica.lineages);
    });

    it("restores to the database that was shipped", async () => {
      const restoreDir = tempDir("kestrel-fixture-restore-");
      scratch.push(restoreDir);
      const out = join(restoreDir, "restored.db");
      const restored = await restoreFromBlobs(
        createBlobstoreFilesystem({ root: BLOBS }),
        "replica/",
        {},
        out,
        undefined,
        undefined,
        { acceptMissingChecksums: version !== "6.1.0" },
      );
      expect(isErr(restored) ? restored.error.message : "ok").toBe("ok");

      const copy = new DatabaseSync(out, { readOnly: true });
      try {
        expect(
          boundaryCast<Array<{ integrity_check: string }>>(copy.prepare("pragma integrity_check").all(), "host"),
        ).toEqual([{ integrity_check: "ok" }]);
        expect(tablesIn(copy)).toEqual(tablesIn(db));
        const dump = (file: DatabaseSync, table: string): string =>
          JSON.stringify(file.prepare(`select * from "${table}" order by rowid`).all());
        for (const table of tablesIn(db)) expect(dump(copy, table), table).toBe(dump(db, table));
      } finally {
        copy.close();
      }
    });
  });

  if (version === "5.8.1") describeStaticExportCopies(rows, keys, BLOBS);
  else describePublicCopies(rows, keys, BLOBS);
  if (version === "6.1.0") describeStorageOf610(rows, keys, BLOBS, manifest);
});

type Rows = <T>(sql: string, ...params: Array<string | number>) => T[];
type Keys = (prefix: string) => string[];

function describeStaticExportCopies(rows: Rows, keys: Keys, blobs: string): void {
  describe("static export copies of media", () => {
    it("exports the same filename from two folders as two separate copies of the right originals", () => {
      const photos = rows<MediaRow>("select * from media_items where filename = ?", "photo.png");
      expect(photos).toHaveLength(2);
      const copies = photos.map((row) => `site/media/${row.folder}/${row.filename}`);
      expect(new Set(copies).size).toBe(2);
      for (const [index, row] of photos.entries()) {
        const copy = readFileSync(join(blobs, copies[index] ?? ""));
        expect(copy.equals(readFileSync(join(blobs, row.key))), copies[index]).toBe(true);
      }
    });

    it("copies every exported media file from the original or variant its key names", () => {
      const items = rows<MediaRow>("select * from media_items");
      const variants = rows<{ mediaId: string; size: string; key: string }>(
        "select mediaId, size, key from images_variants",
      );
      const exported = keys("site/media/");
      expect(exported.length).toBeGreaterThanOrEqual(8);
      for (const key of exported) {
        const rest = key.slice("site/media/".length);
        const original = items.find((row) => `${row.folder === "" ? "" : `${row.folder}/`}${row.filename}` === rest);
        if (original !== undefined) {
          expect(readFileSync(join(blobs, key)).equals(readFileSync(join(blobs, original.key))), key).toBe(true);
          continue;
        }
        const variant = items.flatMap((row) =>
          variants.filter(
            (v) =>
              v.mediaId === row.id &&
              rest.startsWith(`${row.folder === "" ? "" : `${row.folder}/`}${row.filename}.${v.size}.`),
          ),
        );
        expect(variant.length, key).toBeGreaterThan(0);
        expect(readFileSync(join(blobs, key)).equals(readFileSync(join(blobs, variant[0]?.key ?? ""))), key).toBe(true);
      }
    });

    it("links the exported pages to the exported media files and leaves no media id in a url", () => {
      const html = readFileSync(join(blobs, "site", "about", "index.html"), "utf8");
      expect(html).toContain("/media/gallery/photo.png");
      expect(html).toContain("/media/team/photo.png");
      for (const key of keys("site/").filter((name) => name.endsWith(".html")))
        expect(readFileSync(join(blobs, key), "utf8"), key).not.toMatch(/\/media\/[0-9a-f-]{36}\//);
    });
  });
}

function describePublicCopies(rows: Rows, keys: Keys, blobs: string): void {
  describe("public copies of media", () => {
    it("holds a public copy of every item and every variant, equal to what it copies", () => {
      const items = rows<MediaRow>("select * from media_items");
      for (const row of items) {
        const copy = `site/media/${row.id}/${row.filename}`;
        expect(keys(copy), copy).toEqual([copy]);
        if (existsSync(join(blobs, row.key)))
          expect(readFileSync(join(blobs, copy)).equals(readFileSync(join(blobs, row.key))), copy).toBe(true);
      }
      const variants = rows<{ mediaId: string; key: string }>("select mediaId, key from images_variants");
      expect(variants.length).toBeGreaterThanOrEqual(15);
      for (const row of variants) {
        const copy = `site/media/${row.mediaId}/variants/${row.key.split("/").at(-1) ?? ""}`;
        expect(readFileSync(join(blobs, copy)).equals(readFileSync(join(blobs, row.key))), copy).toBe(true);
      }
    });

    it("links the exported pages only to media urls that have a public copy", () => {
      const html = readFileSync(join(blobs, "site", "about", "index.html"), "utf8");
      const photos = rows<MediaRow>("select * from media_items where filename = ?", "photo.png");
      for (const row of photos) expect(html).toContain(`/media/${row.id}/photo.png`);
      const text = (key: string): string =>
        readFileSync(join(blobs, key), "utf8")
          .replaceAll("&quot;", '"')
          .replaceAll("&amp;", "&")
          .replaceAll('\\"', '"');
      const urls = keys("site/")
        .filter((name) => name.endsWith(".html"))
        .flatMap((key) => [...text(key).matchAll(/["'](\/media\/[^"'\s?#\\]+)/g)].map((m) => m[1] ?? ""));
      expect(urls.some((url) => url.includes("/variants/"))).toBe(true);
      for (const url of urls) expect(keys(`site${url}`), url).toEqual([`site${url}`]);
    });
  });
}

function describeStorageOf610(rows: Rows, keys: Keys, blobs: string, manifest: Manifest): void {
  const text = (key: string): string => readFileSync(join(blobs, key), "utf8");
  const parsed = (value: unknown): unknown => JSON.parse(String(value));

  describe("storage written by 6.1", () => {
    it("stores every password hash in the scrypt2 format and the idle clock of the open session", () => {
      expect(
        rows<{ passwordHash: string }>("select passwordHash from authn_users").map(
          (row) => row.passwordHash.split("$")[0],
        ),
      ).toEqual(["scrypt2", "scrypt2"]);
      const sessions = rows<{ lastSeenAt: number | null }>("select lastSeenAt from authn_sessions");
      expect(sessions.length).toBeGreaterThan(0);
      for (const session of sessions) expect(typeof session.lastSeenAt).toBe("number");
    });

    it("records one applied account recovery and one second-factor recovery that left an empty factor", () => {
      expect(rows("select * from authn_recoveries")).toHaveLength(1);
      expect(rows("select * from mfa_recoveries")).toHaveLength(1);
      const admin = rows<{ id: string }>("select id from authn_users where username = 'admin'")[0]?.id ?? "";
      expect(
        rows<{ secret: string; confirmed: number }>(
          "select secret, confirmed from mfa_factors where userId = ?",
          admin,
        ),
      ).toEqual([{ secret: "", confirmed: 0 }]);
    });

    it("keeps a confirmed factor with a known device, its wrong codes and a lock of the known devices' path", () => {
      const factors = rows<{
        devices: string;
        knownFailures: number;
        knownLocks: number;
        knownLockedUntil: number;
        failures: number;
      }>("select devices, knownFailures, knownLocks, knownLockedUntil, failures from mfa_factors where confirmed = 1");
      expect(factors).toHaveLength(1);
      const [factor] = factors;
      expect(boundaryCast<string[]>(parsed(factor?.devices), "json")).toHaveLength(1);
      expect(factor?.knownFailures).toBeGreaterThan(0);
      expect(factor?.knownLocks).toBeGreaterThanOrEqual(1);
      expect(factor?.knownLockedUntil).toBeGreaterThan(0);
      expect(factor?.failures).toBe(0);
    });

    it("keeps the files a moved page left at its old path as pending removal, and the files themselves", () => {
      const pending = rows<{ path: string; pendingRemoval: string }>(
        "select path, pendingRemoval from delivery_publish_status where pendingRemoval is not null",
      );
      expect(pending.map((row) => row.path)).toEqual(["/umgezogen"]);
      expect(
        rows(
          "select id from delivery_publish_status where pendingRemoval is not null and docId = ?",
          manifest.movedPage ?? "",
        ),
      ).toHaveLength(1);
      const entries = boundaryCast<Array<{ path: string; keys: string[]; own: boolean }>>(
        parsed(pending[0]?.pendingRemoval),
        "json",
      );
      expect(entries).toEqual([
        { path: "/umzug", keys: ["site/umzug/index.html", "site/umzug/index.html.gz"], own: false },
      ]);
      for (const key of entries[0]?.keys ?? []) expect(keys(key), key).toContain(key);
      expect(keys("site/umgezogen/")).toEqual(["site/umgezogen/index.html", "site/umgezogen/index.html.gz"]);
    });

    it("keeps the origin of a generated alt text with the checksum of that text", () => {
      const origins = rows<{ textOrigin: string }>(
        "select textOrigin from media_items where textOrigin like '%fixture-describer%'",
      );
      expect(origins).toHaveLength(1);
      const origin = boundaryCast<{ alt: { de: { kind: string; tool: string; model: string; textSha256: string } } }>(
        parsed(origins[0]?.textOrigin),
        "json",
      ).alt.de;
      expect(origin).toMatchObject({ kind: "ai", tool: "fixture-describer", model: "fixture-model-1" });
      expect(origin.textSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("stores a hidden block that the rendered page and its precompressed copy leave out", () => {
      const about = rows<{ body: string }>(
        "select body__de as body from pages where id = ?",
        manifest.pages["about"] ?? "",
      );
      expect(
        boundaryCast<Array<{ hidden?: boolean }>>(parsed(about[0]?.body), "json").filter(
          (block) => block.hidden === true,
        ),
      ).toHaveLength(1);
      expect(text("site/about/index.html")).not.toContain("verborgener");
      expect(text("site/about/index.html")).toContain("Das Team, erweitert.");
    });

    it("holds a gzip copy of every rendered text file, equal to its source", () => {
      const copies = keys("site/").filter((key) => key.endsWith(".gz"));
      expect(copies.length).toBeGreaterThanOrEqual(9);
      for (const key of copies)
        expect(
          gunzipSync(readFileSync(join(blobs, key))).equals(readFileSync(join(blobs, key.slice(0, -3)))),
          key,
        ).toBe(true);
      expect(rows("select id from delivery_state where id = 'precompress'")).toHaveLength(1);
    });

    it("has a workflow history with a planned transition that ran and two planned ones still pending", () => {
      const history = rows<{ transition: string; actorName: string; scheduledByName: string | null }>(
        "select transition, actorName, scheduledByName from workflow_history order by at",
      );
      expect(history).toContainEqual({ transition: "unpublish", actorName: "schedule", scheduledByName: "admin" });
      expect(history.filter((row) => row.transition === "publish")).toHaveLength(2);
      expect(
        rows<{ transition: string; state: string }>(
          "select transition, state from workflow_schedules order by transition",
        ),
      ).toEqual([
        { transition: "publish", state: "pending" },
        { transition: "unpublish", state: "pending" },
      ]);
      expect(rows("select id from revisions_entries where authorName = 'schedule' and authorId is null")).toHaveLength(
        1,
      );
    });

    it("keeps a finished export and a finished migration that skipped the page whose hidden blocks the file lacks", () => {
      const jobs = rows<{ kind: string; phase: string; mode: string | null; summary: string | null }>(
        "select kind, phase, mode, summary from transfer_jobs order by kind",
      );
      expect(jobs.map((job) => [job.kind, job.phase, job.mode])).toEqual([
        ["export", "finished", null],
        ["import", "finished", "migration"],
      ]);
      expect(parsed(jobs[1]?.summary)).toMatchObject({
        "content.pages": { skipped: 1 },
        "content.news": { unchanged: 3 },
        media: { unchanged: 7 },
        users: { unchanged: 2 },
      });
      const entries = rows<{ state: string; outcome: string; reason: string | null; check: string }>(
        'select state, outcome, reason, "check" from transfer_entries',
      );
      expect(entries.every((entry) => entry.state === "settled")).toBe(true);
      const skipped = entries.filter((entry) => entry.outcome === "skipped");
      expect(skipped).toHaveLength(1);
      expect(parsed(skipped[0]?.check)).toMatchObject({ hiddenBlocks: [{ field: "body", count: 1 }] });
    });

    it("names its release in the sealed replica generation and keeps a checksum next to every backup and replica object", () => {
      const sealed = keys("replica/").filter((key) => key.endsWith("/sealed.json"));
      expect(sealed).toHaveLength(1);
      expect(parsed(text(sealed[0] ?? ""))).toMatchObject({ kestrelVersion: "6.1.0" });
      const checksums = keys("").filter((key) => key.endsWith(".sha256") || /-sha256(?:\.|$)/.test(key));
      expect(checksums.length).toBeGreaterThanOrEqual(5);
      for (const key of checksums) {
        const object = key.endsWith(".sha256") ? key.slice(0, -".sha256".length) : key.replace("-sha256", "");
        const recorded = boundaryCast<{ sha256: string; size: number }>(parsed(text(key)), "json");
        const bytes = readFileSync(join(blobs, object));
        expect({ sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }, key).toEqual(recorded);
      }
    });
  });
}
