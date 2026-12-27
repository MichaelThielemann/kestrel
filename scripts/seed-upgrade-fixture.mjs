#!/usr/bin/env node
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { deflateSync, crc32, gunzipSync } from "node:zlib";

export const DEFAULT_VERSION = "5.8.1";
export const DEMO_PASSWORD = "kestrel-demo";
export const EDITOR_PASSWORD = "fixture-editor-pw";
export const IMAGE_SIZES = [
  { name: "thumb", width: 32, height: 32, fit: "cover", format: "webp", quality: 80 },
  { name: "small", width: 64, height: 64, fit: "inside", format: "webp", quality: 80 },
  { name: "wide", width: 96, height: 48, fit: "cover", format: "original", quality: 80 },
];

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SEED_COPY = "seed-upgrade-fixture.mjs";
const SCOPE = "@michaelthielemann";
export const BACKUP_KEY = "backups/kestrel.db";

class GeneratorError extends Error {}

function fail(message) {
  throw new GeneratorError(message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
}

/** The output directory a fixture of `version` is written to without `--out`. */
export function defaultOut(version) {
  return join(REPO, "fixtures", "upgrade", version);
}

function parseArgs(argv) {
  const parsed = { version: DEFAULT_VERSION, out: undefined, keepWork: false, seed: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") parsed.out = resolve(argv[++i] ?? fail("--out needs a directory"));
    else if (arg === "--version") parsed.version = argv[++i] ?? fail("--version needs a release version");
    else if (arg === "--keep-work") parsed.keepWork = true;
    else if (arg === "--seed") parsed.seed = true;
    else fail(`unknown argument ${arg}`);
  }
  if (!Object.hasOwn(SEEDS, parsed.version))
    fail(`no seed for version ${parsed.version}; known: ${VERSIONS.join(", ")}`);
  parsed.out ??= defaultOut(parsed.version);
  return parsed;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path, base));
    else out.push(relative(base, path).split("\\").join("/"));
  }
  return out.sort();
}

function prepareProject(work, version) {
  const tag = `v${version}`;
  const archive = spawnSync("git", ["archive", tag, "examples/minimal"], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  if (archive.status !== 0) fail(`git archive ${tag} failed; fetch the tag first (git fetch --tags)`);
  const extracted = spawnSync("tar", ["-x", "-C", work], { input: archive.stdout });
  if (extracted.status !== 0) fail("tar could not unpack the reference instance");
  const project = join(work, "project");
  cpSync(join(work, "examples", "minimal"), project, { recursive: true });
  rmSync(join(work, "examples"), { recursive: true, force: true });
  for (const leftover of ["manifest.json", "openapi.json", "README.md"])
    rmSync(join(project, leftover), { force: true });
  for (const name of readdirSync(project)) if (name.endsWith(".test.ts")) rmSync(join(project, name), { force: true });

  const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  const dependencies = {};
  for (const name of Object.keys(manifest.dependencies)) dependencies[name] = version;
  for (const name of ["kestrel-backup-blobstore", ...(SEEDS[version].packages ?? [])])
    dependencies[`${SCOPE}/${name}`] = version;
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "upgrade-fixture-project", private: true, type: "module", dependencies }, null, 2)}\n`,
  );
  return project;
}

function installedVersions(project) {
  const versions = {};
  const scope = join(project, "node_modules", "@michaelthielemann");
  for (const name of readdirSync(scope).sort()) {
    versions[`@michaelthielemann/${name}`] = JSON.parse(
      readFileSync(join(scope, name, "package.json"), "utf8"),
    ).version;
  }
  for (const name of ["sharp", "zod"]) {
    const file = join(project, "node_modules", name, "package.json");
    if (existsSync(file)) versions[name] = JSON.parse(readFileSync(file, "utf8")).version;
  }
  return versions;
}

async function generate(options) {
  const { version } = options;
  if (existsSync(options.out) && readdirSync(options.out).length > 0)
    fail(`${options.out} is not empty; remove it first`);
  const work = mkdtempSync(join(tmpdir(), "kestrel-upgrade-fixture-"));
  try {
    const project = prepareProject(work, version);
    run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", "--save-exact"], { cwd: project });
    const versions = installedVersions(project);
    const wrong = Object.entries(versions).filter(
      ([name, installed]) => name.startsWith("@michaelthielemann/") && installed !== version,
    );
    if (wrong.length > 0)
      fail(`installed packages differ from ${version}: ${wrong.map(([n, v]) => `${n}@${v}`).join(", ")}`);

    cpSync(fileURLToPath(import.meta.url), join(project, SEED_COPY));
    run(process.execPath, ["--disable-warning=ExperimentalWarning", SEED_COPY, "--seed", "--version", version], {
      cwd: project,
    });

    const summary = JSON.parse(readFileSync(join(project, "seed-summary.json"), "utf8"));
    mkdirSync(options.out, { recursive: true });
    cpSync(join(project, "data", "kestrel.db"), join(options.out, "kestrel.db"));
    cpSync(join(project, "data", "blobs"), join(options.out, "blobs"), { recursive: true });
    const manifest = {
      version,
      password: { admin: DEMO_PASSWORD, editor: EDITOR_PASSWORD },
      packages: versions,
      ...summary,
      blobs: listFiles(join(options.out, "blobs")),
    };
    writeFileSync(join(options.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const bytes = listFiles(options.out).reduce((sum, file) => sum + statSync(join(options.out, file)).size, 0);
    console.log(`fixture written to ${options.out} (${manifest.blobs.length} blobs, ${bytes} bytes)`);
  } finally {
    if (options.keepWork) console.log(`work directory kept: ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

/** A valid RGB PNG of `width` x `height` whose pixels differ per `seed`, so two seeds never share a checksum. */
export function png(width, height, seed) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const at = y * stride + 1 + x * 3;
      raw[at] = (x * 255) / width + seed * 37;
      raw[at + 1] = (y * 255) / height + seed * 91;
      raw[at + 2] = ((x + y) * 3 + seed * 53) % 256;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect width="48" height="48" fill="#336699"/><circle cx="24" cy="24" r="12" fill="#ffffff"/></svg>',
);

const UPLOADS = [
  { key: "logo", folder: "", filename: "logo.png", contentType: "image/png", data: () => png(96, 48, 1) },
  {
    key: "galleryPhoto",
    folder: "gallery",
    filename: "photo.png",
    contentType: "image/png",
    data: () => png(80, 60, 2),
  },
  { key: "teamPhoto", folder: "team", filename: "photo.png", contentType: "image/png", data: () => png(72, 72, 3) },
  {
    key: "beach",
    folder: "gallery/2026/summer",
    filename: "beach.png",
    contentType: "image/png",
    data: () => png(120, 80, 4),
  },
  { key: "guide", folder: "docs", filename: "guide.pdf", contentType: "application/pdf", data: () => PDF },
  { key: "mark", folder: "", filename: "mark.svg", contentType: "image/svg+xml", data: () => SVG },
  { key: "lost", folder: "gallery", filename: "lost.png", contentType: "image/png", data: () => png(64, 64, 5) },
];

const RASTER_COUNT = UPLOADS.filter((upload) => upload.contentType === "image/png").length;
const FOLDERS = ["gallery", "gallery/2026", "gallery/2026/summer", "team", "docs", "archive"];

const page = (slug, title, body, extra = {}) => ({ slug, title, body, status: "published", ...extra });
const prose = (text) => ({ id: `p-${text.length}`, type: "prose", props: { body: `<p>${text}</p>` } });
const markup = (id, html) => ({ id, type: "prose", props: { body: html } });

async function variantsDone(call, admin) {
  const status = await call("imagesStatus", {}, admin);
  return (
    status.sizes.length === IMAGE_SIZES.length && status.sizes.every((size) => size.variants.done === RASTER_COUNT)
  );
}

async function signIn(call) {
  const admin = (await call("login", { body: { username: "admin", password: DEMO_PASSWORD } })).token;
  await call(
    "createUser",
    { body: { username: "fixture-editor", password: EDITOR_PASSWORD, roles: ["editor"] } },
    admin,
  );
  const editor = (await call("login", { body: { username: "fixture-editor", password: EDITOR_PASSWORD } })).token;
  return { admin, editor };
}

async function uploadAll(call, admin) {
  for (const folder of FOLDERS)
    await call("createMediaFolder", { params: { path: folder }, body: { path: folder } }, admin);
  const media = {};
  for (const upload of UPLOADS) {
    media[upload.key] = await call(
      "uploadMedia",
      {
        body: { folder: upload.folder },
        files: [{ field: "file", filename: upload.filename, contentType: upload.contentType, data: upload.data() }],
      },
      admin,
    );
  }
  await call(
    "updateMedia",
    { params: { id: media.logo.id }, body: { locale: "de", alt: "Firmenlogo", title: "Logo" } },
    admin,
  );
  await call(
    "updateMedia",
    { params: { id: media.logo.id }, body: { locale: "en", alt: "Company logo", title: "Logo" } },
    admin,
  );
  await call(
    "updateMedia",
    { params: { id: media.galleryPhoto.id }, body: { locale: "en", alt: "A gallery photo" } },
    admin,
  );
  return media;
}

async function settingsAndRedirects(call, admin) {
  await call(
    "setSettings",
    {
      body: {
        locale: "de",
        title: "Beispielseite",
        description: "Erfundene Inhalte",
        navigation: [
          { label: "Start", path: "/" },
          { label: "Über uns", path: "/about" },
        ],
      },
    },
    admin,
  );
  await call(
    "setSettings",
    {
      body: {
        locale: "en",
        title: "Example site",
        description: "Invented content",
        navigation: [{ label: "Start", path: "/" }],
      },
    },
    admin,
  );
  await call(
    "setRedirects",
    {
      body: {
        rules: [
          { from: "/old-about", to: "/about", status: "301" },
          { from: "/team", to: "/about", status: "302" },
        ],
      },
    },
    admin,
  );
}

async function labelFirstRevision(call, admin, id) {
  const revisions = await call("pageRevisions", { params: { id }, body: {}, query: { locale: "de" } }, admin);
  await call(
    "labelPageRevision",
    { params: { id, revisionId: revisions.items.at(-1).id }, body: { label: "first version" } },
    admin,
  );
}

async function fill581({ kestrel, call, until, root, isErr }) {
  const { admin, editor } = await signIn(call);
  const media = await uploadAll(call, admin);
  await until("variants of every raster image", () => variantsDone(call, admin));

  const file = (item) => `/media/${item.id}/file`;
  const variant = (item, size, ext) => `/media/${item.id}/variants/${size}.${ext}`;
  const aboutMedia = markup(
    "m-about",
    [
      `<p><img src="${file(media.teamPhoto)}" alt="Team"> <img src="${file(media.galleryPhoto)}" alt="Gallery"></p>`,
      `<p><img src="${variant(media.teamPhoto, "thumb", "webp")}" alt="Team thumbnail"> <img src="${variant(media.galleryPhoto, "thumb", "webp")}" alt="Gallery thumbnail"></p>`,
      `<p><img src="${variant(media.beach, "small", "webp")}" alt="Beach"> <img src="${variant(media.beach, "wide", "png")}" alt="Beach, wide"></p>`,
      `<p><img src="${file(media.beach)}" alt="Beach original"> <img src="${file(media.mark)}" alt="Mark"> <a href="${file(media.guide)}">Guide</a></p>`,
    ].join(""),
  );
  const galleryMedia = markup(
    "m-gallery",
    `<p><img src="${variant(media.lost, "thumb", "webp")}" alt="Missing original"> <img src="${variant(media.galleryPhoto, "wide", "png")}" alt="Gallery, wide"></p>`,
  );
  const homeEnMedia = markup(
    "m-home-en",
    `<p><img src="${file(media.logo)}" alt="Logo"> <img src="${variant(media.logo, "small", "webp")}" alt="Logo, small"></p>`,
  );
  const imageBlock = (id) => ({ id: `i-${id.slice(0, 8)}`, type: "image", props: { image: id, alt: "Fixture image" } });

  const create = async (token, body) => (await call("createPage", { body }, token)).document;
  const home = await create(admin, {
    locale: "de",
    ...page(
      "home",
      "Startseite",
      [
        { id: "h1", type: "hero", props: { heading: "Willkommen", image: media.logo.id } },
        prose('Eine erfundene Startseite. <a href="https://example.com/info">Mehr</a>'),
      ],
      { hero: media.logo.id },
    ),
  });
  await call(
    "updatePage",
    {
      params: { id: home.id },
      body: {
        locale: "en",
        ...page(
          "home",
          "Home",
          [
            { id: "h1", type: "hero", props: { heading: "Welcome", image: media.logo.id } },
            prose("An invented start page."),
            homeEnMedia,
          ],
          { hero: media.logo.id },
        ),
      },
    },
    admin,
  );
  const about = await create(admin, {
    locale: "de",
    ...page("about", "Über uns", [prose("Das Team."), imageBlock(media.teamPhoto.id)], { hero: media.teamPhoto.id }),
  });
  const gallery = await create(admin, {
    locale: "de",
    ...page(
      "gallery",
      "Galerie",
      [imageBlock(media.galleryPhoto.id), imageBlock(media.beach.id), imageBlock(media.lost.id), galleryMedia],
      { hero: media.beach.id },
    ),
  });
  const draft = await create(editor, {
    locale: "de",
    ...page("entwurf", "Entwurf", [prose("Noch nicht fertig.")], { status: "draft" }),
  });

  await settingsAndRedirects(call, admin);
  await call("replicationSnapshot", {}, admin);

  await call(
    "updatePage",
    { params: { id: home.id }, body: { locale: "de", title: "Startseite (neu)", hero: media.galleryPhoto.id } },
    admin,
  );
  await labelFirstRevision(call, admin, home.id);
  await call(
    "updatePage",
    {
      params: { id: about.id },
      body: {
        locale: "de",
        body: [prose("Das Team, erweitert."), imageBlock(media.teamPhoto.id), imageBlock(media.logo.id), aboutMedia],
      },
    },
    admin,
  );
  await call("updatePage", { params: { id: gallery.id }, body: { locale: "de", hero: media.lost.id } }, admin);
  await call("updatePage", { params: { id: draft.id }, body: { locale: "de", title: "Entwurf 2" } }, editor);
  await call("replicate", {});
  await call("rebuildReferences", {}, admin);
  await call("rebuildLinks", {}, admin);
  await call("publishAllPages", {}, admin);
  await call("syncImages", {}, admin);
  await call("logout", {}, editor);

  const persistence = kestrel.contracts.get({ name: "persistence@1" });
  const variants = await persistence.findMany(
    "images_variants",
    { mediaId: { eq: media.galleryPhoto.id }, size: { eq: "thumb" } },
    { limit: 1 },
  );
  const original = isErr(variants) ? undefined : variants.value.items[0];
  if (original === undefined) throw new Error("no thumb variant to duplicate");
  const copy = { ...original };
  delete copy.id;
  for (let i = 0; i < 2; i++) {
    const added = await persistence.createOne("images_variants", { ...copy, updatedAt: original.updatedAt + i + 1 });
    if (isErr(added)) throw new Error(`cannot duplicate a variant row: ${added.error.message}`);
  }

  rmSync(join(root, "data", "blobs", media.lost.key), { force: true });

  return {
    media: Object.fromEntries(
      Object.entries(media).map(([name, item]) => [
        name,
        { id: item.id, key: item.key, folder: item.folder, filename: item.filename },
      ]),
    ),
    missingOriginal: media.lost.id,
    duplicatedVariant: { mediaId: media.galleryPhoto.id, size: "thumb", rows: 3 },
    pages: { home: home.id, about: about.id, gallery: gallery.id, draft: draft.id },
  };
}

async function fillIdKeyLayout({ kestrel, call, until, root, isErr }, options = {}) {
  const persistence = kestrel.contracts.get({ name: "persistence@1" });
  const rowsOf = async (collection, filter = {}) => {
    const found = await persistence.findMany(collection, filter, { limit: 500 });
    if (isErr(found)) throw new Error(`cannot read ${collection}: ${found.error.message}`);
    return found.value.items;
  };

  const { admin, editor } = await signIn(call);
  const media = await uploadAll(call, admin);
  await until("variants of every raster image", () => variantsDone(call, admin));
  const keys = new Map((await rowsOf("media_items")).map((row) => [row.id, row.key]));
  const variantPaths = {};
  for (const [name, item] of Object.entries(media)) {
    const read = await call("getMedia", { params: { id: item.id } }, admin);
    variantPaths[name] = Object.fromEntries((read.variants ?? []).map((v) => [v.size, v.path]));
  }

  const file = (name) => media[name].path;
  const variant = (name, size) => variantPaths[name][size] ?? fail(`no ${size} variant of ${name}`);
  const aboutMedia = markup(
    "m-about",
    [
      `<p><img src="${file("teamPhoto")}" alt="Team"> <img src="${file("galleryPhoto")}" alt="Gallery"></p>`,
      `<p><img src="${variant("teamPhoto", "thumb")}" alt="Team thumbnail"> <img src="${variant("galleryPhoto", "thumb")}" alt="Gallery thumbnail"></p>`,
      `<p><img src="${variant("beach", "small")}" alt="Beach"> <img src="${variant("beach", "wide")}" alt="Beach, wide"></p>`,
      `<p><img src="${file("beach")}" alt="Beach original"> <img src="${file("mark")}" alt="Mark"> <a href="${file("guide")}">Guide</a></p>`,
    ].join(""),
  );
  const galleryMedia = markup(
    "m-gallery",
    `<p><img src="${variant("lost", "thumb")}" alt="Missing original"> <img src="${variant("galleryPhoto", "wide")}" alt="Gallery, wide"></p>`,
  );
  const homeEnMedia = markup(
    "m-home-en",
    `<p><img src="${file("logo")}" alt="Logo"> <img src="${variant("logo", "small")}" alt="Logo, small"></p>`,
  );
  const imageBlock = (name) => ({
    id: `i-${media[name].id.slice(0, 8)}`,
    type: "image",
    props: { image: media[name].path, alt: "Fixture image" },
  });

  const create = (token, body) => call("createPage", { body }, token);
  const home = await create(admin, {
    locale: "de",
    ...page(
      "home",
      "Startseite",
      [
        { id: "h1", type: "hero", props: { heading: "Willkommen", image: media.logo.path } },
        prose('Eine erfundene Startseite. <a href="https://example.com/info">Mehr</a>'),
      ],
      { hero: media.logo.id },
    ),
  });
  await call(
    "updatePage",
    {
      params: { id: home.id },
      body: {
        locale: "en",
        ...page(
          "home",
          "Home",
          [
            { id: "h1", type: "hero", props: { heading: "Welcome", image: media.logo.path } },
            prose("An invented start page."),
            homeEnMedia,
          ],
          { hero: media.logo.id },
        ),
      },
    },
    admin,
  );
  const hidden = options.hiddenBlocks ? [{ ...markup("p-hidden", `<p>${HIDDEN_TEXT}</p>`), hidden: true }] : [];
  const about = await create(admin, {
    locale: "de",
    ...page("about", "Über uns", [prose("Das Team."), imageBlock("teamPhoto")], { hero: media.teamPhoto.id }),
  });
  const history = await create(admin, {
    locale: "de",
    ...page("geschichte", "Geschichte", [prose("Eine erfundene Chronik.")], { parent: about.id }),
  });
  const gallery = await create(admin, {
    locale: "de",
    ...page("gallery", "Galerie", [imageBlock("galleryPhoto"), imageBlock("beach"), galleryMedia], {
      hero: media.beach.id,
    }),
  });
  const draft = await create(editor, {
    locale: "de",
    ...page("entwurf", "Entwurf", [prose("Noch nicht fertig.")], { status: "draft" }),
  });

  await settingsAndRedirects(call, admin);

  await call(
    "updatePage",
    { params: { id: home.id }, body: { locale: "de", title: "Startseite (neu)", hero: media.galleryPhoto.id } },
    admin,
  );
  await labelFirstRevision(call, admin, home.id);
  await call(
    "updatePage",
    {
      params: { id: about.id },
      body: {
        locale: "de",
        body: [prose("Das Team, erweitert."), ...hidden, imageBlock("teamPhoto"), imageBlock("logo"), aboutMedia],
      },
    },
    admin,
  );
  await call("updatePage", { params: { id: gallery.id }, body: { locale: "de", hero: media.lost.id } }, admin);
  await call("rebuildReferences", {}, admin);
  await call("rebuildLinks", {}, admin);
  await call("publishAllPages", {}, admin);
  await call("syncImages", {}, admin);
  await call("syncPublicMedia", {});

  const blobs = join(root, "data", "blobs");
  const rendered = [
    "site/index.html",
    "site/en/index.html",
    "site/about/index.html",
    "site/about/geschichte/index.html",
    "site/gallery/index.html",
    "site/llms.txt",
    "site/llms-full.txt",
    "site/sitemap.xml",
    "site/robots.txt",
  ];
  const exported = [
    ...rendered,
    ...(options.precompressed ? rendered.map((key) => `${key}.gz`) : []),
    "site/redirects.json",
  ];
  const llmsFull = (key) => {
    const bytes = readFileSync(join(blobs, ...key.split("/")));
    return (key.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
  };
  await until("the static export", async () => {
    const busy = (await rowsOf("delivery_publish_status")).filter(
      (row) => row.staleAt != null || row.claimedBy != null,
    );
    if (busy.length > 0 || !exported.every((key) => existsSync(join(blobs, key)))) return false;
    return exported
      .filter((key) => key.startsWith("site/llms-full.txt"))
      .every((key) => llmsFull(key).includes("Startseite (neu)"));
  });

  const extra = options.beforeSnapshot
    ? await options.beforeSnapshot({ kestrel, call, until, root, isErr, admin, editor, media, rowsOf })
    : {};

  await call("replicationSnapshot", {}, admin);
  await call("updatePage", { params: { id: draft.id }, body: { locale: "de", title: "Entwurf 2" } }, editor);
  await call("replicate", {});
  await call("logout", {}, editor);

  rmSync(join(blobs, keys.get(media.lost.id)), { force: true });

  return {
    media: Object.fromEntries(
      Object.entries(media).map(([name, item]) => [
        name,
        { id: item.id, key: keys.get(item.id), folder: item.folder, filename: item.filename, path: item.path },
      ]),
    ),
    missingOriginal: media.lost.id,
    pages: { home: home.id, about: about.id, history: history.id, gallery: gallery.id, draft: draft.id },
    ...extra,
  };
}

function fill601(context) {
  return fillIdKeyLayout(context);
}

export const HIDDEN_TEXT = "Ein verborgener Hinweis.";
const DEVICE_COOKIE_KEY = "Zml4dHVyZS1kZXZpY2UtY29va2llLWtleS0zMi1ieXQ";
const DEVICE_BUCKET = "deviceLogin";
const MOVED_PAGE = { from: "umzug", to: "umgezogen" };
const MFA_SECRET_KEY = "Zml4dHVyZS1zZWNvbmQtZmFjdG9yLWtleS0zMi1ieXQ";
const AI_ORIGIN = { kind: "ai", tool: "fixture-describer", model: "fixture-model-1" };
const CHECK_MODULES = { authz: "authz/roles", validate: "validate/jsonschema", sanitize: "sanitize/svg" };
const TRANSFER_ROUTES = [
  { pipeline: "importTransferPageCreate", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importTransferPageUpdate", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importTransferNewsCreate", save: "createNews", kind: "create", collection: "news" },
  { pipeline: "importTransferNewsUpdate", save: "updateNews", kind: "update", collection: "news" },
  { pipeline: "importTransferMediaUpload", save: "uploadMedia", kind: "upload" },
  { pipeline: "importTransferMediaDetails", save: "updateMedia", kind: "details" },
  { pipeline: "importTransferMediaFraming", save: "setMediaFraming", kind: "framing" },
  { pipeline: "importTransferUser", save: "createUser", kind: "user" },
];
const TRANSFER_EXPORTS = [
  {
    pipeline: "exportTransferPages",
    read: "listAllPages",
    area: "content",
    collection: "pages",
    blockFields: ["body"],
  },
  { pipeline: "exportTransferNews", read: "listNews", area: "content", collection: "news" },
  { pipeline: "exportTransferMedia", read: "listMedia", area: "media" },
  { pipeline: "exportTransferUsers", read: "listUsers", area: "users" },
];
const TRANSFER_OPERATIONS = {
  startTransferExport: "transfer.startExport",
  transferExportPart: "transfer.exportPart",
  createTransferUpload: "transfer.createUpload",
  uploadTransferPart: "transfer.uploadPart",
  stageTransfer: "transfer.stage",
  checkTransfer: "transfer.check",
  confirmTransfer: "transfer.confirm",
  readTransferJob: "transfer.job",
};

async function configure610({ config, pipelines }) {
  const { definePipeline } = await import("@michaelthielemann/kestrel/definePipeline");
  const { deriveTransferPipelines } = await import(`${SCOPE}/kestrel-transfer-default`);
  const moduleOf = (name) => CHECK_MODULES[name.split(".")[0]];
  const derived = deriveTransferPipelines(pipelines, TRANSFER_ROUTES, { moduleOf }, TRANSFER_EXPORTS);
  if (derived.refused.length > 0)
    throw new Error(`cannot derive the transfer pipelines: ${JSON.stringify(derived.refused)}`);

  const authn = config.modules.find((entry) => entry.use.endsWith("/kestrel-authn-multi"));
  const recovery = { username: "admin", passwordHash: authn.config.bootstrap.passwordHash };
  const changes = {
    "kestrel-authn-multi": { idleTimeoutSeconds: 3600, hashFormat: "scrypt2", recovery },
    "kestrel-delivery-static": { precompress: true },
  };
  const ratelimit = config.modules.find((entry) => entry.use.endsWith("/kestrel-ratelimit-memory"));
  changes["kestrel-ratelimit-memory"] = {
    buckets: {
      ...ratelimit.config.buckets,
      [DEVICE_BUCKET]: {
        limit: 20,
        windowSeconds: 60,
        key: "username",
        counts: "failures",
        knownDevices: { limit: 20, windowSeconds: 60 },
      },
    },
    deviceCookies: { secretKey: DEVICE_COOKIE_KEY, secure: false },
  };
  for (const entry of config.modules) {
    const change = changes[entry.use.slice(SCOPE.length + 1)];
    if (change !== undefined) entry.config = { ...entry.config, ...change };
  }
  const added = {
    "kestrel-mfa-totp": {
      secretKey: MFA_SECRET_KEY,
      enforce: "none",
      recovery,
      knownDeviceMaxFailures: 3,
      knownDeviceLockSeconds: 1,
    },
    "kestrel-transfer-default": { routes: TRANSFER_ROUTES, exports: TRANSFER_EXPORTS },
  };
  for (const [name, moduleConfig] of Object.entries(added))
    config.modules.push({ use: `${SCOPE}/${name}`, config: moduleConfig });
  config.triggers.push(...derived.triggers);

  const gate = ["authn.requireUser", "authz.requireRole", "authz.require:users.manage"];
  const own = [
    ...Object.entries(TRANSFER_OPERATIONS).map(([name, step]) => definePipeline({ name, steps: [...gate, step] })),
    definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
    definePipeline({ name: "setupSecondFactor", steps: ["mfa.startSetup"] }),
    definePipeline({
      name: "signInWithSecondFactor",
      steps: [
        `ratelimit.check:${DEVICE_BUCKET}`,
        "authn.login",
        "mfa.check",
        `ratelimit.rememberDevice:${DEVICE_BUCKET}`,
      ],
    }),
  ];
  return {
    pipelines: [...pipelines, ...derived.pipelines, ...own],
    recorded: {
      modules: {
        ...changes,
        ...added,
      },
    },
  };
}

async function news610({ kestrel, call, until, rowsOf, admin, editor }) {
  const cron = { trigger: { kind: "cron", name: "seed" } };
  const transition = (id, name) =>
    call(
      `transitionNews${name}`,
      { params: { id }, query: { locale: "de" }, body: {}, payload: { locale: "de" } },
      admin,
    );
  const schedule = (id, name, at) =>
    call(
      `scheduleTransitionNews${name}`,
      { params: { id }, query: { locale: "de" }, body: { at }, payload: { locale: "de", at } },
      admin,
    );
  const create = async (token, title) =>
    (await call("createNews", { body: { locale: "de", title, status: "draft" } }, token)).id;

  const hours = await create(editor, "Öffnungszeiten");
  await transition(hours, "Publish");
  await schedule(hours, "Unpublish", Date.now() + 30 * 86_400_000);
  const upcoming = await create(editor, "Herbstfest");
  await schedule(upcoming, "Publish", Date.now() + 60 * 86_400_000);
  const pause = await create(admin, "Sommerpause");
  await transition(pause, "Publish");
  const due = Date.now() + 1_500;
  await schedule(pause, "Unpublish", due);
  await until("the planned unpublish to fall due", async () => Date.now() > due + 100);
  const emitted = await kestrel.run("emitDueTransitions", cron);
  if (emitted.status >= 400) throw new Error(`emitDueTransitions: ${emitted.status} ${emitted.error ?? ""}`);
  await until(
    "the planned unpublish to run",
    async () => !(await rowsOf("workflow_schedules")).some((row) => row.documentId === pause),
  );
  return { hours, upcoming, pause };
}

async function transfer610({ kestrel, call, until }, admin) {
  const cron = { trigger: { kind: "cron", name: "seed" } };
  const advanceUntil = async (label, id, phase) => {
    let job;
    await until(label, async () => {
      const advanced = await kestrel.run("advanceTransfers", cron);
      if (advanced.status >= 400) throw new Error(`advanceTransfers: ${advanced.status} ${advanced.error ?? ""}`);
      job = await call("readTransferJob", { params: { id } }, admin);
      if (job.phase === "failed") throw new Error(`transfer job ${id} failed: ${JSON.stringify(job.failure)}`);
      return job.phase === phase;
    });
    return job;
  };

  const started = await call(
    "startTransferExport",
    { body: { content: ["pages", "news"], media: true, users: true, omitHiddenBlocks: true } },
    admin,
  );
  const exported = await advanceUntil("the transfer export", started.id, "finished");
  const parts = [];
  for (let part = 0; part < exported.parts; part++) {
    const read = await call(
      "transferExportPart",
      { params: { id: exported.id }, query: { part: String(part) }, payload: { part: String(part) } },
      admin,
    );
    parts.push(Buffer.from(read.data));
  }
  const file = Buffer.concat(parts);
  const sha256 = createHash("sha256").update(file).digest("hex");
  if (sha256 !== exported.sha256) throw new Error("the downloaded export does not match its checksum");

  const upload = await call("createTransferUpload", { body: { size: file.length, sha256 } }, admin);
  await call(
    "uploadTransferPart",
    {
      params: { id: upload.id },
      body: { part: "0" },
      payload: { part: "0" },
      files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
    },
    admin,
  );
  await call("stageTransfer", { params: { id: upload.id } }, admin);
  await call("checkTransfer", { params: { id: upload.id }, body: { mode: "migration" } }, admin);
  await advanceUntil("the transfer check", upload.id, "checked");
  await call("confirmTransfer", { params: { id: upload.id }, body: { conflictMode: "skip" } }, admin);
  const imported = await advanceUntil("the transfer import", upload.id, "finished");
  return { export: exported.id, import: imported.id };
}

const refusedRemovals = { prefix: null, count: 0 };

function refusingRemovals(definition, failure, err) {
  const setup = definition.setup;
  return {
    ...definition,
    async setup(...args) {
      const blobs = await setup.apply(definition, args);
      return new Proxy(blobs, {
        get(target, name) {
          const value = Reflect.get(target, name, target);
          if (name !== "remove") return typeof value === "function" ? value.bind(target) : value;
          return async (key, ...rest) => {
            if (refusedRemovals.prefix !== null && key.startsWith(refusedRemovals.prefix)) {
              refusedRemovals.count += 1;
              return err(failure("TRANSIENT", `the blobstore refused to remove ${key}`));
            }
            return value.call(target, key, ...rest);
          };
        },
      });
    },
  };
}

async function wrap610({ config, modules }) {
  const { failure } = await import("@michaelthielemann/kestrel/errors");
  const { err } = await import("@michaelthielemann/kestrel/result");
  return modules.map((definition, index) =>
    config.modules[index].use.endsWith("/kestrel-blobstore-filesystem")
      ? refusingRemovals(definition, failure, err)
      : definition,
  );
}

async function moved610({ call, until, rowsOf, root, admin }) {
  const blobs = join(root, "data", "blobs");
  const created = await call(
    "createPage",
    { body: { locale: "de", ...page(MOVED_PAGE.from, "Umzug", [prose("Diese Seite zieht um.")]) } },
    admin,
  );
  const settled = async () =>
    (await rowsOf("delivery_publish_status", { docId: { eq: created.id } })).filter(
      (row) => row.state === "live" && row.staleAt == null && row.claimedBy == null,
    );
  await until(
    "the page that moves to be exported",
    async () => (await settled()).length === 1 && existsSync(join(blobs, "site", MOVED_PAGE.from, "index.html.gz")),
  );
  refusedRemovals.prefix = `site/${MOVED_PAGE.from}/`;
  await call("updatePage", { params: { id: created.id }, body: { locale: "de", slug: MOVED_PAGE.to } }, admin);
  await until("the moved page to leave its old files pending removal", async () => {
    const rows = await settled();
    return (
      rows.length === 1 &&
      rows[0].path === `/${MOVED_PAGE.to}` &&
      Array.isArray(rows[0].pendingRemoval) &&
      rows[0].pendingRemoval.length > 0 &&
      existsSync(join(blobs, "site", MOVED_PAGE.to, "index.html.gz"))
    );
  });
  return created.id;
}

async function devices610({ kestrel, call, until, rowsOf }) {
  const { base32Decode, totp } = await import(`${SCOPE}/kestrel-mfa-totp/impl`);
  const trigger = { kind: "http", name: "seed" };
  const credentials = { username: "fixture-editor", password: EDITOR_PASSWORD };
  const signIn = (code, cookie) =>
    kestrel.run("signInWithSecondFactor", {
      trigger,
      body: { ...credentials, code },
      payload: { ...credentials, code },
      headers: cookie === undefined ? {} : { cookie },
    });
  const setup = await call("setupSecondFactor", { body: credentials, payload: credentials });
  const confirmed = await signIn(totp(base32Decode(setup.secret), Math.floor(Date.now() / 30_000)));
  if (confirmed.status >= 400) throw new Error(`signInWithSecondFactor: ${confirmed.status} ${confirmed.error ?? ""}`);
  const cookie =
    (confirmed.cookies ?? []).map((line) => line.split(";")[0]).find((pair) => pair.includes("=")) ??
    fail("no device cookie was issued");
  const known = await signIn(confirmed.result.recoveryCodes[0], cookie);
  if (known.status >= 400)
    throw new Error(`signInWithSecondFactor with a recovery code: ${known.status} ${known.error ?? ""}`);
  for (const result of [confirmed, known]) await call("logout", {}, result.result.token);

  const factor = async () => (await rowsOf("mfa_factors")).find((row) => row.confirmed);
  const wrong = async () => {
    const refused = await signIn("000000", cookie);
    if (refused.status < 400) throw new Error("a wrong code from the known device was accepted");
  };
  for (let i = 0; i < 3; i++) await wrong();
  const locked = await factor();
  if (!(locked.knownLocks >= 1)) throw new Error("three wrong codes from the known device did not lock its path");
  await until("the lock of the known devices to end", async () => Date.now() > locked.knownLockedUntil + 50);
  await wrong();
  if (!((await factor()).knownFailures > 0)) throw new Error("a wrong code after the lock was not counted");
}

async function fill610(context) {
  return fillIdKeyLayout(context, {
    hiddenBlocks: true,
    precompressed: true,
    beforeSnapshot: async (ctx) => {
      const { call, admin, media } = ctx;
      await call(
        "updateMedia",
        {
          params: { id: media.galleryPhoto.id },
          body: { locale: "de", alt: "Ein Galeriefoto", textOrigin: { alt: AI_ORIGIN } },
        },
        admin,
      );
      const moved = await moved610(ctx);
      await devices610(ctx);
      const news = await news610(ctx);
      const transfer = await transfer610(ctx, admin);
      return { news, transfer, movedPage: moved };
    },
  });
}

const SEEDS = {
  "5.8.1": { fill: fill581, backups: 2 },
  "6.0.1": { fill: fill601, backups: 1 },
  "6.1.0": {
    fill: fill610,
    backups: 1,
    packages: ["kestrel-transfer-default", "kestrel-mfa-totp"],
    configure: configure610,
    wrap: wrap610,
  },
};

/** The release versions this generator has a seed for. */
export const VERSIONS = Object.freeze(Object.keys(SEEDS));

async function seed(version) {
  const { boot } = await import("@michaelthielemann/kestrel");
  const { loadConfig, loadModules, loadPipelines } = await import("@michaelthielemann/kestrel/load");
  const { isErr } = await import("@michaelthielemann/kestrel/result");
  const { DatabaseSync } = await import("node:sqlite");
  const root = process.cwd();

  const config = await loadConfig(resolve(root, "kestrel.config.ts"));
  config.triggers = config.triggers.filter((trigger) => trigger.event !== undefined);
  delete config.http;
  const images = config.modules.find((entry) => entry.use.includes("images-default"));
  images.config = { ...images.config, sizes: IMAGE_SIZES };

  const loaded = await loadPipelines(root, config.pipelinesDir ?? "./pipelines");
  const { pipelines, recorded } = SEEDS[version].configure
    ? await SEEDS[version].configure({ config, pipelines: loaded })
    : { pipelines: loaded, recorded: {} };
  const loadedModules = await loadModules(root, config);
  const modules = SEEDS[version].wrap ? await SEEDS[version].wrap({ config, modules: loadedModules }) : loadedModules;
  const quiet = new Proxy(
    {},
    {
      get: (_target, level) =>
        level === "warn" || level === "error" ? (...args) => console.error(level, ...args) : () => {},
    },
  );
  const kestrel = await boot({ config, modules, pipelines, logger: quiet, root });
  await kestrel.start();

  const trigger = { kind: "http", name: "seed" };
  const call = async (name, input = {}, token) => {
    const result = await kestrel.run(name, {
      trigger,
      ...input,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (result.status >= 400)
      throw new Error(
        `${name}: ${result.status} ${result.code ?? ""} ${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`,
      );
    return result.result;
  };
  const until = async (label, check) => {
    for (let i = 0; i < 400; i++) {
      if (await check()) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  const filled = await SEEDS[version].fill({ kestrel, call, until, root, isErr });

  await call("replicate", {});
  await kestrel.stop();

  const db = new DatabaseSync(join(root, "data", "kestrel.db"), { readOnly: true });
  const tables = db
    .prepare("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' order by name")
    .all()
    .map((row) => row.name);
  const counts = {};
  for (const table of tables) counts[table] = db.prepare(`select count(*) as n from "${table}"`).get().n;
  db.close();

  const blobs = join(root, "data", "blobs");
  const { createBackupBlobstore } = await import(`${SCOPE}/kestrel-backup-blobstore/impl`);
  const { createBlobstoreFilesystem } = await import(`${SCOPE}/kestrel-blobstore-filesystem/impl`);
  let backupClock = Date.now();
  const backup = createBackupBlobstore(
    { file: join(root, "data", "kestrel.db"), key: BACKUP_KEY, restoreOnStart: false, versions: 3 },
    createBlobstoreFilesystem({ root: blobs }),
    () => backupClock,
  );
  let backedUp;
  for (let i = 0; i < SEEDS[version].backups; i++) {
    backedUp = await backup.backup();
    if (isErr(backedUp)) throw new Error(`cannot back up the database: ${backedUp.error.message}`);
    backupClock += 60_000;
  }

  const summary = {
    ...filled,
    imageSizes: IMAGE_SIZES.map((size) => size.name),
    config: { images: { sizes: IMAGE_SIZES }, httpTriggers: false, triggers: "event-only", ...recorded },
    collections: counts,
    backup: { key: BACKUP_KEY, versions: backedUp.value.versions },
  };
  writeFileSync(join(root, "seed-summary.json"), JSON.stringify(summary));
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.seed) await seed(options.version);
    else await generate(options);
  } catch (error) {
    if (!(error instanceof GeneratorError)) throw error;
    console.error(`seed-upgrade-fixture: ${error.message}`);
    process.exit(1);
  }
}
