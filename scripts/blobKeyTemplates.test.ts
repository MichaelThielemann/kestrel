import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { checksumKey } from "../packages/backup-blobstore/impl.ts";
import { blobAreas as backupAreas } from "../packages/backup-blobstore/module.ts";
import { blobKeyTemplates as deliveryTemplates } from "../packages/delivery-static/blobKeys.ts";
import { blobAreas as deliveryAreas } from "../packages/delivery-static/module.ts";
import { blobKeyTemplates as imagesTemplates } from "../packages/images-default/blobKeys.ts";
import { blobAreas as imagesAreas } from "../packages/images-default/module.ts";
import { blobKeyTemplates as mediaTemplates } from "../packages/media-default/blobKeys.ts";
import { blobAreas as mediaAreas } from "../packages/media-default/module.ts";
import { blobKeyTemplates as redirectsTemplates } from "../packages/redirects-default/blobKeys.ts";
import { blobAreas as redirectsAreas } from "../packages/redirects-default/module.ts";
import {
  blobAreas as replicationAreas,
  configSchema as replicationConfig,
} from "../packages/replication-sqlite/module.ts";
import { blobKeyTemplates as transferTemplates } from "../packages/transfer-default/blobKeys.ts";
import { blobAreas as transferAreas } from "../packages/transfer-default/module.ts";
import {
  bootCurrent,
  bootedConfig,
  cli,
  copyFixture,
  exportSettled,
  FIXTURE_VERSIONS,
  hashes,
  MISSING_ORIGINAL_ANSWERS,
  PROJECT,
  projectModuleConfigs,
  query,
  readManifest,
  ROOT,
  trigger,
} from "./upgradeFixtureCopy.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

async function freshPng(): Promise<Uint8Array> {
  const generator = boundaryCast<{ png: (width: number, height: number, seed: number) => Uint8Array }>(
    await import(pathToFileURL(join(ROOT, "scripts", "seed-upgrade-fixture.mjs")).href),
    "host",
  );
  return generator.png(120, 80, 4242);
}

async function variantsRendered(db: string, mediaId: string, sizes: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const done = query(
      db,
      `SELECT COUNT(*) AS n FROM images_variants WHERE mediaId = '${mediaId}' AND state = 'done'`,
    )[0]?.n;
    if (done === sizes) return;
    await new Promise((settle) => setTimeout(settle, 50));
  }
  throw new Error(`the variants of ${mediaId} did not render`);
}

interface Template {
  name: string;
  option: string;
  prefix: string;
  pattern: string;
}

const MODULES: Array<[string, (input: unknown) => Template[]]> = [
  ["@michaelthielemann/kestrel-media-default", mediaTemplates],
  ["@michaelthielemann/kestrel-images-default", imagesTemplates],
  ["@michaelthielemann/kestrel-delivery-static", deliveryTemplates],
  ["@michaelthielemann/kestrel-redirects-default", redirectsTemplates],
  ["@michaelthielemann/kestrel-transfer-default", transferTemplates],
];

interface Area {
  prefix: string;
  role: string;
}

const AREAS: Array<[string, (input: unknown) => Area[]]> = [
  ["@michaelthielemann/kestrel-media-default", mediaAreas],
  ["@michaelthielemann/kestrel-images-default", imagesAreas],
  ["@michaelthielemann/kestrel-delivery-static", deliveryAreas],
  ["@michaelthielemann/kestrel-redirects-default", redirectsAreas],
  ["@michaelthielemann/kestrel-transfer-default", transferAreas],
  ["@michaelthielemann/kestrel-replication-sqlite", replicationAreas],
];

const TRANSFER = "@michaelthielemann/kestrel-transfer-default";
const UPLOAD_PART = "transfer-default: part of an uploaded file";

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matcherOf(template: Template, ids: readonly string[], sizes: readonly string[]): RegExp {
  const choice = (values: readonly string[]): string => `(?:${values.map(escape).join("|")})`;
  const body = template.pattern
    .split(/(\{[^}]+\})/)
    .map((part) => {
      if (!part.startsWith("{")) return escape(part);
      const name = part.slice(1, -1);
      if (name.endsWith("/")) return "(?:[^/]+/)*";
      if (name === "id" || name === "mediaId") return choice(ids);
      if (name === "size") return choice(sizes);
      if (name === "extension") return "[A-Za-z0-9]+";
      return "[^/]+";
    })
    .join("");
  return new RegExp(`^${escape(template.prefix)}${body}$`);
}

describe.each(FIXTURE_VERSIONS)(
  "the blob key templates of the modules, on the %s fixture brought to this release",
  (version) => {
    const manifest = readManifest(version);
    const work = tempDir("kestrel-blob-key-templates-");
    const copy = { db: join(work, "kestrel.db"), blobs: join(work, "blobs") };
    let templates: Array<Template & { module: string; matcher: RegExp }> = [];
    let keys: string[] = [];
    let legacyKeys: string[] = [];
    let exportCopies5x = new Set<string>();
    let areas: Array<Area & { module: string }> = [];
    let transport: (key: string) => boolean = () => false;
    const transferBooted = manifest.config.modules?.["kestrel-transfer-default"] !== undefined;
    let fresh = { id: "", keys: [] as string[] };

    beforeAll(async () => {
      copyFixture(version, work);
      const items = query(copy.db, "SELECT id, folder, filename FROM media_items");
      const location = (row: Record<string, unknown>): string =>
        `${String(row.folder) === "" ? "" : `${String(row.folder)}/`}${String(row.filename)}`;
      exportCopies5x = new Set(
        version.startsWith("5.")
          ? [
              ...items.map((row) => `site/media/${location(row)}`),
              ...query(copy.db, "SELECT mediaId, size, key FROM images_variants").map(
                (v) =>
                  `site/media/${location(items.find((row) => row.id === v.mediaId) ?? {})}.${String(v.size)}.${String(v.key).split(".").at(-1) ?? ""}`,
              ),
            ]
          : [],
      );

      const answers = join(work, "answers.json");
      writeFileSync(answers, JSON.stringify(MISSING_ORIGINAL_ANSWERS));
      const migrated = await cli([
        "migrate",
        "--root",
        PROJECT,
        "--db",
        copy.db,
        "--blobs-dir",
        copy.blobs,
        "--answers",
        answers,
        "--json",
      ]);
      if (migrated.code !== 0) throw new Error(`kestrel upgrade migrate failed: ${migrated.errors}`);

      const configs = await projectModuleConfigs();
      templates = MODULES.filter(([module]) => module !== TRANSFER || transferBooted).flatMap(([module, of]) =>
        of(bootedConfig(manifest, module, configs.get(module))).map((template) => ({
          ...template,
          module,
          matcher: /$^/,
        })),
      );
      areas = [
        ...AREAS.filter(([module]) => module !== TRANSFER || transferBooted).flatMap(([module, of]) =>
          of(bootedConfig(manifest, module, configs.get(module))).map((area) => ({ ...area, module })),
        ),
        ...backupAreas({ file: "./data/kestrel.db", source: "./data/snapshot.db", key: manifest.backup.key }).map(
          (area) => ({ ...area, module: "@michaelthielemann/kestrel-backup-blobstore" }),
        ),
      ];
      const replicaPrefix = replicationConfig.parse(
        configs.get("@michaelthielemann/kestrel-replication-sqlite") ?? {},
      ).prefix;
      transport = (key) =>
        key.startsWith(replicaPrefix) ||
        key === manifest.backup.key ||
        key.startsWith(`${manifest.backup.key}.`) ||
        key.startsWith(checksumKey(manifest.backup.key, manifest.backup.key));

      const { kestrel } = await bootCurrent(copy, manifest);
      try {
        const reconcile = await kestrel.run("reconcileForUpgradeCheck", { trigger, payload: {} });
        legacyKeys = boundaryCast<{ legacyKeys: string[] }>(reconcile.result, "json").legacyKeys;
        expect((await kestrel.run("syncPublicMedia", { trigger, payload: {} })).status).toBe(200);
        const login = await kestrel.run("login", {
          trigger,
          payload: { username: "admin", password: manifest.password.admin },
        });
        const headers = { authorization: `Bearer ${boundaryCast<{ token: string }>(login.result, "json").token}` };
        const uploaded = await kestrel.run("uploadMedia", {
          trigger,
          headers,
          files: [{ field: "file", filename: "fresh.png", contentType: "image/png", data: await freshPng() }],
        });
        expect(uploaded.status, JSON.stringify(uploaded.result)).toBe(200);
        fresh.id = boundaryCast<{ id: string }>(uploaded.result, "json").id;
        await variantsRendered(copy.db, fresh.id, manifest.imageSizes.length);
        expect((await kestrel.run("publishAllPages", { trigger, headers, payload: {} })).status).toBe(200);
        await exportSettled(
          copy,
          templates
            .filter((t) => t.module.endsWith("delivery-static"))
            .map((t) => `${t.prefix}${t.pattern.replace("{locale}", "de").replace("{collection}/{file}", "news/de")}`)
            .filter((key) => !key.includes("{")),
        );
      } finally {
        await kestrel.stop();
      }
      keys = Object.keys(hashes(copy.blobs)).sort();
      fresh = { ...fresh, keys: keys.filter((key) => key.includes(fresh.id)) };
      const ids = query(copy.db, "SELECT id FROM media_items").map((row) => String(row.id));
      for (const template of templates) template.matcher = matcherOf(template, ids, manifest.imageSizes);
    }, 120_000);

    afterAll(() => {
      rmSync(work, { recursive: true, force: true });
    });

    it("describes every kind of key the modules write with the reference configuration and the options the fixture booted with", () => {
      const precompressed =
        bootedConfig(manifest, "@michaelthielemann/kestrel-delivery-static", {}).precompress === true;
      const searched = templates.some((template) => template.name === "search index");
      const exported = templates.some((template) => template.name === "data file");
      const copies = precompressed
        ? [
            "gzip copy of a rendered output",
            "sitemap.xml.gz",
            "robots.txt.gz",
            "llms.txt.gz",
            "llms-full.txt.gz",
            ...(searched ? ["search index.gz"] : []),
            ...(exported ? ["data file.gz"] : []),
          ].map((name) => `delivery-static: ${name}`)
        : [];
      expect(templates.map((t) => `${t.module.replace("@michaelthielemann/kestrel-", "")}: ${t.name}`)).toEqual([
        "media-default: original",
        "media-default: public copy",
        "images-default: variant",
        "images-default: public copy of a variant",
        "delivery-static: rendered output",
        "delivery-static: sitemap.xml",
        "delivery-static: robots.txt",
        "delivery-static: llms.txt",
        "delivery-static: llms-full.txt",
        ...(searched ? ["delivery-static: search index"] : []),
        ...(exported ? ["delivery-static: data file"] : []),
        ...copies,
        "redirects-default: redirect list",
        ...(transferBooted
          ? [
              "transfer-default: part of an uploaded file",
              "transfer-default: part of an export archive",
              "transfer-default: media file staged by an import",
            ]
          : []),
      ]);
    });

    it("matches the original, the variants and their public copies of a medium uploaded on this release, one template each", () => {
      const hits = new Map<string, string[]>();
      for (const key of fresh.keys) {
        const matching = templates
          .filter((template) => template.matcher.test(key))
          .map((t) => `${t.module.replace("@michaelthielemann/kestrel-", "")}: ${t.name}`);
        expect(matching, key).toHaveLength(1);
        hits.set(matching[0]!, [...(hits.get(matching[0]!) ?? []), key]);
      }
      expect(hits.get("media-default: original")).toHaveLength(1);
      expect(hits.get("media-default: public copy")).toHaveLength(1);
      expect(hits.get("images-default: variant")).toHaveLength(manifest.imageSizes.length);
      expect(hits.get("images-default: public copy of a variant")).toHaveLength(manifest.imageSizes.length);
    });

    it("hits every template with at least one key of the blob directory, apart from the parts of an upload, which staging removes", () => {
      for (const template of templates.filter(
        (t) => `${t.module.replace("@michaelthielemann/kestrel-", "")}: ${t.name}` !== UPLOAD_PART,
      ))
        expect(
          keys.filter((key) => template.matcher.test(key)).length,
          `${template.module}: ${template.name}`,
        ).toBeGreaterThan(0);
    });

    it("matches every key of the blob directory with a template, apart from transport, the 5.x keys media.reconcile names and the 5.x export copies", () => {
      const unmatched = keys.filter((key) => !templates.some((template) => template.matcher.test(key)));
      const excluded = {
        transport: unmatched.filter(transport),
        legacyKeys: unmatched.filter((key) => legacyKeys.includes(key)),
        exportCopies5x: unmatched.filter((key) => exportCopies5x.has(key)),
      };
      const left = unmatched.filter((key) => !transport(key) && !legacyKeys.includes(key) && !exportCopies5x.has(key));
      expect(left).toEqual([]);
      expect(excluded.transport.length).toBeGreaterThan(0);
      if (version.startsWith("5.")) {
        expect(excluded.legacyKeys.sort()).toEqual([...legacyKeys].sort());
        expect(excluded.legacyKeys.length).toBeGreaterThan(0);
        expect(excluded.exportCopies5x.length).toBeGreaterThan(0);
      } else {
        expect(excluded.legacyKeys).toEqual([]);
        expect(excluded.exportCopies5x).toEqual([]);
      }
    });

    it("names an area for every key of the blob directory", () => {
      expect(keys.filter((key) => !areas.some((area) => key.startsWith(area.prefix)))).toEqual([]);
      for (const area of areas)
        expect(
          keys.filter((key) => key.startsWith(area.prefix)).length,
          `${area.module}: ${area.prefix}`,
        ).toBeGreaterThan(0);
    });

    it("gives every key a module writes an area of that module", () => {
      for (const template of templates) {
        const own = areas.filter((area) => area.module === template.module);
        expect(
          keys.filter((key) => template.matcher.test(key) && !own.some((area) => key.startsWith(area.prefix))),
          `${template.module}: ${template.name}`,
        ).toEqual([]);
      }
    });

    it("matches no transport key with a template", () => {
      for (const key of keys.filter(transport))
        expect(
          templates.filter((template) => template.matcher.test(key)).map((t) => t.name),
          key,
        ).toEqual([]);
    });
  },
);

describe("the blob key templates of delivery-static with precompress", () => {
  const base = { types: { pages: {} }, prefix: "site/", siteUrl: "https://example.org", llms: { full: true } };
  const names = (input: unknown): string[] => deliveryTemplates(input).map((template) => template.name);

  it("lists the gzip copies only when the option is set", () => {
    expect(names(base)).toEqual(["rendered output", "sitemap.xml", "robots.txt", "llms.txt", "llms-full.txt"]);
    expect(names({ ...base, precompress: true })).toEqual([
      "rendered output",
      "sitemap.xml",
      "robots.txt",
      "llms.txt",
      "llms-full.txt",
      "gzip copy of a rendered output",
      "sitemap.xml.gz",
      "robots.txt.gz",
      "llms.txt.gz",
      "llms-full.txt.gz",
    ]);
  });

  it("matches every copy with its own template, and no source with a copy template", () => {
    const templates = deliveryTemplates({ ...base, precompress: true }).map((template) => ({
      ...template,
      matcher: matcherOf(template, [], []),
    }));
    const matching = (key: string): string[] =>
      templates.filter((template) => template.matcher.test(key)).map((template) => template.name);
    expect(matching("site/index.html.gz")).toEqual(["gzip copy of a rendered output"]);
    expect(matching("site/en/kontakt/index.pdf.gz")).toEqual(["gzip copy of a rendered output"]);
    expect(matching("site/index.html")).toEqual(["rendered output"]);
    for (const file of ["sitemap.xml", "robots.txt", "llms.txt", "llms-full.txt"]) {
      expect(matching(`site/${file}.gz`)).toEqual([`${file}.gz`]);
      expect(matching(`site/${file}`)).toEqual([file]);
    }
  });

  it("lists the search index files of the locales, and their copies, only with search.enabled", () => {
    const templates = deliveryTemplates({ ...base, precompress: true, search: { enabled: true } }).map((template) => ({
      ...template,
      matcher: matcherOf(template, [], []),
    }));
    const matching = (key: string): string[] =>
      templates.filter((template) => template.matcher.test(key)).map((template) => template.name);
    expect(matching("site/_search/de.json")).toEqual(["search index"]);
    expect(matching("site/_search/de-CH.json.gz")).toEqual(["search index.gz"]);
    expect(names(base)).not.toContain("search index");
  });

  it("lists the data files, every part and copy, only with a collection in data.collections", () => {
    const data = { collections: { team: { liveWhen: {}, fields: ["name"] } } };
    const templates = deliveryTemplates({ ...base, precompress: true, data }).map((template) => ({
      ...template,
      matcher: matcherOf(template, [], []),
    }));
    const matching = (key: string): string[] =>
      templates.filter((template) => template.matcher.test(key)).map((template) => template.name);
    expect(matching("site/_data/team/de.json")).toEqual(["data file"]);
    expect(matching("site/_data/team/de.2.json")).toEqual(["data file"]);
    expect(matching("site/_data/team/de-CH.2.json.gz")).toEqual(["data file.gz"]);
    expect(names(base)).not.toContain("data file");
  });
});
