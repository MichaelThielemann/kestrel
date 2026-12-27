import { createHash, randomBytes, randomUUID } from "node:crypto";
import { zipSync, type Zippable } from "fflate";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";
import { STAGED_CHUNK_BYTES } from "./staging.ts";
import { ENTRIES, JOBS, type EntryRow, type JobRow } from "./store.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

const ANNA = "user-anna";
const BEN = "user-ben";
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const jsonl = (values: readonly unknown[]): Uint8Array =>
  encode(values.map((value) => JSON.stringify(value)).join("\n") + "\n");

const PAGE = randomUUID();
const PARENT = randomUUID();
const IMAGE = randomUUID();
const USER = randomUUID();
const PNG = Uint8Array.from({ length: 300 }, (_, index) => (index * 7) % 251);

const PAGES = {
  kind: "multi",
  locales: ["de", "en"],
  fields: { title: "text", parent: "ref", body: "richtext" },
  count: 2,
} as const;

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { content: { pages: PAGES }, media: { count: 1 }, users: { count: 1 } },
    ...overrides,
  };
}

const MEDIA_ENTRY = {
  id: IMAGE,
  file: "files/0",
  filename: "garden.png",
  folder: "photos",
  contentType: "image/png",
  checksum: sha(PNG),
  provenance: { origin: "human" },
  locales: { de: { alt: "Garten" } },
  framing: { focus: { x: 0.1, y: 0.2, w: 0.3, h: 0.3 }, crops: { "16:9": { x: 0, y: 0.1, w: 1, h: 0.5625 } } },
};

function members(): Record<string, Uint8Array> {
  return {
    "content/pages.jsonl": jsonl([
      { id: PARENT, locales: { de: { title: "Start", parent: null } } },
      {
        id: PAGE,
        locales: {
          de: { title: "Über uns", parent: PARENT, body: "<p>Hallo</p>" },
          en: { title: "About us", parent: PARENT },
        },
      },
    ]),
    "media.jsonl": jsonl([MEDIA_ENTRY]),
    "users.jsonl": jsonl([{ id: USER, username: "clara", roles: ["editor"], active: true }]),
    "files/0": PNG,
  };
}

function archive(
  files: Record<string, Uint8Array>,
  manifest: Record<string, unknown> = baseManifest(),
  listed: Record<string, Uint8Array> = files,
): Uint8Array {
  const sums = Object.fromEntries(
    Object.entries(listed).map(([name, data]) => [name, { sha256: sha(data), bytes: data.length }]),
  );
  const zippable: Zippable = { "manifest.json": encode(JSON.stringify({ ...manifest, members: sums })) };
  for (const [name, data] of Object.entries(files)) zippable[name] = data;
  return zipSync(zippable);
}

async function harness(config: Record<string, unknown> = {}) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  let clock = 1_000_000;
  const emitted: Array<{ name: string; data: Record<string, unknown> }> = [];
  const transfer = await createTransferDefault(configSchema.parse(config), {
    db,
    blobs,
    events: { emit: async (name, data) => void emitted.push({ name, data }), on: () => () => {} },
    now: () => clock,
  });
  const upload = async (file: Uint8Array, user = ANNA, partSize = 97) => {
    const job = expectOk(await transfer.createUpload(user, file.length, sha(file)));
    for (let index = 0; index * partSize < file.length; index++)
      expectOk(await transfer.appendPart(job.id, user, index, file.subarray(index * partSize, (index + 1) * partSize)));
    return job.id;
  };
  const rows = async (jobId: string) =>
    expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId }, { sort: { n: "asc" } })).items;
  const keys = async (prefix: string) => expectOk(await blobs.list(prefix)).map((blob) => blob.key);
  return { db, blobs, transfer, upload, rows, keys, emitted, advance: (ms: number) => (clock += ms) };
}

async function refusalOf(file: Uint8Array, config: Record<string, unknown> = {}) {
  const { transfer, upload, rows, keys } = await harness(config);
  const jobId = await upload(file);
  const error = expectErr(await transfer.stage(jobId, ANNA), "VALIDATION");
  const job = expectOk(await transfer.job(jobId));
  expect(job?.phase).toBe("failed");
  expect(await rows(jobId)).toEqual([]);
  expect(await keys("transfer/")).toEqual([]);
  return { ...error.details, message: error.message };
}

describe("staging a file in the archive shape", () => {
  it("stages one entry per document locale, media item, framing and user, and keeps the media file", async () => {
    const { transfer, upload, rows, keys, blobs } = await harness();
    const jobId = await upload(archive(members()));
    const job = expectOk(await transfer.stage(jobId, ANNA));
    expect(job).toMatchObject({
      phase: "staged",
      parts: 0,
      failure: null,
      counts: { content: { pages: 2 }, media: 1, framing: 1, users: 1 },
    });
    expect(job.manifest).toMatchObject({ kestrelVersion: "6.1.0", areas: { content: { pages: PAGES } } });
    expect(job.manifest).not.toHaveProperty("members");
    const staged = await rows(jobId);
    expect(staged.map((row) => [row.n, row.area, row.collection, row.locale, row.sourceId])).toEqual([
      [0, "content", "pages", "de", PARENT],
      [1, "content", "pages", "de", PAGE],
      [2, "content", "pages", "en", PAGE],
      [3, "media", null, null, IMAGE],
      [4, "framing", null, null, IMAGE],
      [5, "users", null, null, USER],
    ]);
    expect(staged[2]?.data).toEqual({ title: "About us", parent: PARENT });
    expect(staged[3]?.data).not.toHaveProperty("framing");
    const file = staged[3]?.file ?? [];
    expect(file).toHaveLength(1);
    expect(expectOk(await blobs.get(file[0] ?? ""))).toEqual(PNG);
    expect(await keys(`transfer/uploads/${jobId}/`)).toEqual([]);
  });

  it("cuts a large media file into chunks of the staging size", async () => {
    const big = randomBytes(STAGED_CHUNK_BYTES + 10);
    const files: Record<string, Uint8Array> = { ...members(), "files/0": big };
    files["media.jsonl"] = jsonl([
      {
        id: IMAGE,
        file: "files/0",
        filename: "big.bin",
        folder: "",
        contentType: "application/pdf",
        checksum: sha(big),
        provenance: null,
        locales: {},
      },
    ]);
    const { transfer, upload, rows, blobs } = await harness();
    const jobId = await upload(archive(files), ANNA, 1024 * 1024);
    expectOk(await transfer.stage(jobId, ANNA));
    const keys = (await rows(jobId)).find((row) => row.area === "media")?.file ?? [];
    expect(keys).toHaveLength(2);
    const sizes = await Promise.all(keys.map(async (key) => expectOk(await blobs.get(key))?.length));
    expect(sizes).toEqual([STAGED_CHUNK_BYTES, 10]);
  });

  it("refuses a member name that leaves the archive", async () => {
    expect(await refusalOf(archive({ ...members(), "../../outside": encode("x") }))).toMatchObject({
      reason: "archive",
    });
  });

  it("refuses a symbolic link", async () => {
    const zippable: Zippable = {
      "manifest.json": encode(
        JSON.stringify(baseManifest({ areas: {}, members: { link: { sha256: sha(encode("/etc")), bytes: 4 } } })),
      ),
      link: [encode("/etc"), { os: 3, attrs: 0o120777 << 16 }],
    };
    const refusal = await refusalOf(zipSync(zippable));
    expect(refusal).toMatchObject({ reason: "archive" });
    expect(refusal.message).toContain("symbolic link");
  });

  it("refuses members that differ only in letter case", async () => {
    const refusal = await refusalOf(archive({ ...members(), "USERS.jsonl": encode("{}") }));
    expect(refusal).toMatchObject({ reason: "archive" });
    expect(refusal.message).toContain("occurs twice");
  });

  it("refuses a member the manifest does not list, and one it lists that is missing", async () => {
    const files = members();
    const { "users.jsonl": users, ...rest } = files;
    expect(await refusalOf(archive(files, baseManifest(), rest))).toMatchObject({
      reason: "archive",
      member: "users.jsonl",
    });
    expect(users).toBeDefined();
    expect(await refusalOf(archive(rest, baseManifest(), files))).toMatchObject({
      reason: "archive",
      member: "users.jsonl",
    });
  });

  it("refuses a member whose SHA-256 differs from the manifest", async () => {
    const files = members();
    expect(
      await refusalOf(
        archive(
          { ...files, "users.jsonl": jsonl([{ id: USER, username: "eve", roles: ["admin"], active: true }]) },
          baseManifest(),
          files,
        ),
      ),
    ).toMatchObject({ reason: "archive" });
    const same = jsonl([{ id: USER, username: "eve", roles: ["x"], active: true }]);
    const forged = jsonl([{ id: USER, username: "eve", roles: ["y"], active: true }]);
    expect(same.length).toBe(forged.length);
    expect(
      await refusalOf(archive({ ...files, "users.jsonl": forged }, baseManifest(), { ...files, "users.jsonl": same })),
    ).toMatchObject({ reason: "checksum", member: "users.jsonl" });
  });

  it("refuses a media file that differs from its entry's checksum", async () => {
    const files = members();
    const other = PNG.map((byte) => byte ^ 1);
    expect(await refusalOf(archive({ ...files, "files/0": other }))).toMatchObject({
      reason: "checksum",
      member: "files/0",
    });
  });

  it("refuses a newer format version and names both versions", async () => {
    const refusal = await refusalOf(archive(members(), baseManifest({ formatVersion: 2 })));
    expect(refusal).toMatchObject({ reason: "format-version" });
    expect(refusal.message).toContain("format version 2");
    expect(refusal.message).toContain("format version 1");
  });

  it("refuses another format", async () => {
    expect(await refusalOf(archive(members(), baseManifest({ format: "other" })))).toMatchObject({ reason: "format" });
  });

  it.each([
    ["an id that is not a UUID", { id: "../../etc", locales: { de: { title: "x" } } }],
    ["a reference that is not a UUID", { id: PAGE, locales: { de: { title: "x", parent: "pages/1" } } }],
    ["a field the manifest does not name", { id: PAGE, locales: { de: { title: "x", secret: 1 } } }],
    ["a locale the manifest does not name", { id: PAGE, locales: { fr: { title: "x" } } }],
    ["a member beside id and locales", { id: PAGE, locales: { de: { title: "x" } }, createdAt: 1 }],
  ])("refuses a document with %s", async (_, document) => {
    const files = {
      ...members(),
      "content/pages.jsonl": jsonl([{ id: PARENT, locales: { de: { title: "Start" } } }, document]),
    };
    expect(await refusalOf(archive(files))).toMatchObject({
      reason: "invalid-entry",
      member: "content/pages.jsonl",
      line: 2,
    });
  });

  it("refuses the keys __proto__, constructor and prototype", async () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const line = `{"id":"${PARENT}","locales":{"de":{"title":"x","${key}":{"polluted":true}}}}`;
      const files = {
        ...members(),
        "content/pages.jsonl": encode(`${line}\n${JSON.stringify({ id: PAGE, locales: { de: { title: "y" } } })}\n`),
      };
      const refusal = await refusalOf(archive(files));
      expect(refusal).toMatchObject({ reason: "invalid-entry", line: 1 });
      expect(refusal.message).toContain(key);
    }
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  it("reads a field as deep as a write takes it, and refuses a deeper one before it is parsed", async () => {
    const page = (levels: number): string =>
      `{"id":"${PARENT}","locales":{"de":{"title":${"[".repeat(levels)}${"]".repeat(levels)}}}}\n${JSON.stringify({ id: PAGE, locales: { de: {} } })}\n`;
    const refusalAt = async (levels: number) =>
      refusalOf(archive({ ...members(), "content/pages.jsonl": encode(page(levels)) }));
    const { transfer, upload, rows } = await harness();
    const jobId = await upload(archive({ ...members(), "content/pages.jsonl": encode(page(512)) }), ANNA, 4096);
    expectOk(await transfer.stage(jobId, ANNA));
    expect((await rows(jobId)).find((row) => row.sourceId === PARENT)?.data).toMatchObject({
      title: JSON.parse(`${"[".repeat(512)}${"]".repeat(512)}`) as unknown,
    });
    expect(await refusalAt(513)).toMatchObject({
      reason: "invalid-entry",
      line: 1,
      message: expect.stringContaining(
        "title: more than 512 lists and objects stand inside each other in it; take out",
      ) as unknown,
    });
    expect(await refusalAt(600)).toMatchObject({
      reason: "invalid-entry",
      line: 1,
      message: expect.stringContaining("nested deeper than 518 levels") as unknown,
    });
  });

  it("refuses a line longer than maxEntryBytes", async () => {
    const files = {
      ...members(),
      "content/pages.jsonl": jsonl([
        { id: PARENT, locales: { de: { title: "x".repeat(5000) } } },
        { id: PAGE, locales: { de: {} } },
      ]),
    };
    expect(await refusalOf(archive(files), { maxEntryBytes: 4096 })).toMatchObject({
      reason: "limit",
      limit: "maxEntryBytes",
    });
  });

  it("refuses an id twice in a collection and a media file named twice", async () => {
    const twice = {
      ...members(),
      "content/pages.jsonl": jsonl([
        { id: PAGE, locales: { de: { title: "a" } } },
        { id: PAGE, locales: { de: { title: "b" } } },
      ]),
    };
    expect(await refusalOf(archive(twice))).toMatchObject({ reason: "duplicate-id", line: 2 });
    const media = MEDIA_ENTRY;
    const shared = { ...members(), "media.jsonl": jsonl([media, { ...media, id: randomUUID() }]) };
    expect(
      await refusalOf(
        archive(
          shared,
          baseManifest({ areas: { content: { pages: PAGES }, media: { count: 2 }, users: { count: 1 } } }),
        ),
      ),
    ).toMatchObject({ reason: "invalid-entry", member: "media.jsonl", line: 2 });
  });

  it("refuses framing that does not match the format", async () => {
    const media = MEDIA_ENTRY;
    const files = { ...members(), "media.jsonl": jsonl([{ ...media, framing: { focus: { x: "left" }, crops: {} } }]) };
    const refusal = await refusalOf(archive(files));
    expect(refusal).toMatchObject({ reason: "invalid-entry", member: "media.jsonl" });
    expect(refusal.message).toContain("framing");
  });

  it("refuses a user entry carrying a password", async () => {
    const files = {
      ...members(),
      "users.jsonl": jsonl([{ id: USER, username: "clara", roles: [], active: true, passwordHash: "x" }]),
    };
    expect(await refusalOf(archive(files))).toMatchObject({ reason: "invalid-entry", member: "users.jsonl" });
  });

  it("refuses counts that differ from the manifest and a file no media entry names", async () => {
    expect(
      await refusalOf(
        archive(
          members(),
          baseManifest({
            areas: { content: { pages: { ...PAGES, count: 3 } }, media: { count: 1 }, users: { count: 1 } },
          }),
        ),
      ),
    ).toMatchObject({ reason: "format" });
    expect(await refusalOf(archive({ ...members(), "files/1": PNG }))).toMatchObject({
      reason: "format",
      member: "files/1",
    });
  });

  it("refuses more entries than maxImportEntries", async () => {
    expect(await refusalOf(archive(members()), { maxImportEntries: 3 })).toMatchObject({
      reason: "limit",
      limit: "maxImportEntries",
    });
  });

  it("refuses an archive that inflates past maxUncompressedBytes", async () => {
    expect(await refusalOf(archive(members()), { maxUncompressedBytes: 1200, maxEntryBytes: 1200 })).toMatchObject({
      reason: "limit",
      limit: "maxUncompressedBytes",
    });
  });

  it("refuses a truncated archive whose checksum the upload declared", async () => {
    const whole = archive(members());
    expect(await refusalOf(whole.subarray(0, whole.length - 30))).toMatchObject({ reason: "archive" });
  });
});

describe("staging a file in the JSON shape", () => {
  const file = (body: Record<string, unknown>) =>
    encode(
      JSON.stringify({
        manifest: baseManifest({ areas: { content: { pages: { ...PAGES, count: 1 } }, users: { count: 1 } } }),
        ...body,
      }),
    );

  it("stages documents and users", async () => {
    const { transfer, upload, rows } = await harness();
    const jobId = await upload(
      file({
        content: { pages: [{ id: PAGE, locales: { en: { title: "About" } } }] },
        users: [{ id: USER, username: "clara", roles: [], active: false }],
      }),
    );
    expect(expectOk(await transfer.stage(jobId, ANNA)).counts).toEqual({
      content: { pages: 1 },
      media: 0,
      framing: 0,
      users: 1,
    });
    expect((await rows(jobId)).map((row) => row.area)).toEqual(["content", "users"]);
  });

  it("refuses media, members beside the four areas, and a file over maxJsonBytes", async () => {
    const ok = {
      content: { pages: [{ id: PAGE, locales: { en: { title: "About" } } }] },
      users: [{ id: USER, username: "clara", roles: [], active: false }],
    };
    expect(await refusalOf(file({ ...ok, media: [{ id: IMAGE }] }))).toMatchObject({ reason: "format" });
    expect(await refusalOf(file({ ...ok, extra: true }))).toMatchObject({ reason: "format" });
    expect(await refusalOf(file(ok), { maxJsonBytes: 100 })).toMatchObject({ reason: "limit", limit: "maxJsonBytes" });
  });

  it("answers UNSUPPORTED for a file that is neither a ZIP archive nor JSON", async () => {
    const { transfer, upload } = await harness();
    const jobId = await upload(encode("%PDF-1.7 not a transfer file"));
    expect(expectErr(await transfer.stage(jobId, ANNA), "UNSUPPORTED").details).toMatchObject({
      reason: "unsupported",
    });
  });
});

describe("uploads in parts", () => {
  it("refuses a part out of order and one past the declared size", async () => {
    const { transfer } = await harness();
    const data = encode("0123456789");
    const job = expectOk(await transfer.createUpload(ANNA, data.length, sha(data)));
    expect(
      expectErr(await transfer.appendPart(job.id, ANNA, 1, data.subarray(0, 5)), "CONFLICT").details,
    ).toMatchObject({ reason: "order", expected: 0 });
    expectOk(await transfer.appendPart(job.id, ANNA, 0, data.subarray(0, 5)));
    expect(
      expectErr(await transfer.appendPart(job.id, ANNA, 0, data.subarray(0, 5)), "CONFLICT").details,
    ).toMatchObject({ reason: "order", expected: 1 });
    expectErr(await transfer.appendPart(job.id, ANNA, 1, encode("56789-and-more")), "PAYLOAD_TOO_LARGE");
    expect(expectOk(await transfer.appendPart(job.id, ANNA, 1, data.subarray(5)))).toMatchObject({
      phase: "uploaded",
      received: 10,
      parts: 2,
    });
  });

  it("fails an upload whose bytes do not match its SHA-256 and removes its parts", async () => {
    const { transfer, keys, emitted } = await harness();
    const job = expectOk(await transfer.createUpload(ANNA, 4, sha(encode("abcd"))));
    expect(expectErr(await transfer.appendPart(job.id, ANNA, 0, encode("abce")), "VALIDATION").details).toMatchObject({
      reason: "checksum",
    });
    expect(emitted).toEqual([
      { name: "transfer.failed", data: { jobId: job.id, userId: ANNA, kind: "import", reason: "checksum" } },
    ]);
    expect(expectOk(await transfer.job(job.id))).toMatchObject({ phase: "failed", failure: { reason: "checksum" } });
    expect(await keys("transfer/")).toEqual([]);
  });

  it("refuses to stage an upload that is still missing parts", async () => {
    const { transfer } = await harness();
    const data = archive(members());
    const job = expectOk(await transfer.createUpload(ANNA, data.length, sha(data)));
    expectOk(await transfer.appendPart(job.id, ANNA, 0, data.subarray(0, 100)));
    expect(expectErr(await transfer.stage(job.id, ANNA), "CONFLICT").details).toMatchObject({ reason: "phase" });
  });

  it("keeps an upload to the user who opened it", async () => {
    const { transfer, upload } = await harness();
    const data = encode("abcd");
    const job = expectOk(await transfer.createUpload(ANNA, 4, sha(data)));
    expectErr(await transfer.appendPart(job.id, BEN, 0, data), "NOT_FOUND");
    const full = await upload(archive(members()));
    expectErr(await transfer.stage(full, BEN), "NOT_FOUND");
    provesObjectBinding("transfer/default", "uploadPart");
  });

  it("refuses an upload over maxArchiveBytes and more than maxOpenUploads per user", async () => {
    const { transfer } = await harness({ maxArchiveBytes: 1000, maxOpenUploads: 1 });
    expect(
      expectErr(await transfer.createUpload(ANNA, 1001, sha(encode("x"))), "PAYLOAD_TOO_LARGE").details,
    ).toMatchObject({ limit: "maxArchiveBytes" });
    expectOk(await transfer.createUpload(ANNA, 10, sha(encode("x"))));
    expect(expectErr(await transfer.createUpload(ANNA, 10, sha(encode("y"))), "CONFLICT").details).toMatchObject({
      reason: "too-many-uploads",
      limit: "maxOpenUploads",
    });
    expectOk(await transfer.createUpload(BEN, 10, sha(encode("x"))));
  });

  it("refuses a part beyond maxParts", async () => {
    const { transfer } = await harness({ maxParts: 2 });
    const job = expectOk(await transfer.createUpload(ANNA, 3, sha(encode("abc"))));
    expectOk(await transfer.appendPart(job.id, ANNA, 0, encode("a")));
    expectOk(await transfer.appendPart(job.id, ANNA, 1, encode("b")));
    expect(
      expectErr(await transfer.appendPart(job.id, ANNA, 2, encode("c")), "PAYLOAD_TOO_LARGE").details,
    ).toMatchObject({ limit: "maxParts" });
  });

  it("stages a file only once", async () => {
    const { transfer, upload } = await harness();
    const jobId = await upload(archive(members()));
    const [first, second] = await Promise.all([transfer.stage(jobId, ANNA), transfer.stage(jobId, ANNA)]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
  });
});

describe("an upload that was left before its end", () => {
  const DATA = encode("0123456789");

  it("is given back to its user, who sends the missing parts and stages it, also with maxOpenUploads reached", async () => {
    const { transfer, db, advance } = await harness({ maxOpenUploads: 1, uploadTtlSeconds: 60 });
    const file = archive(members());
    const opened = expectOk(await transfer.createUpload(ANNA, file.length, sha(file)));
    expectOk(await transfer.appendPart(opened.id, ANNA, 0, file.subarray(0, 100)));
    advance(50_000);

    const again = expectOk(await transfer.createUpload(ANNA, file.length, sha(file)));
    expect(again).toMatchObject({
      id: opened.id,
      phase: "uploading",
      received: 100,
      parts: 1,
      createdAt: opened.createdAt,
      expiresAt: opened.expiresAt + 50_000,
    });
    expect(
      expectOk(await transfer.appendPart(again.id, ANNA, again.parts, file.subarray(again.received))),
    ).toMatchObject({ phase: "uploaded" });
    expect(expectOk(await transfer.createUpload(ANNA, file.length, sha(file)))).toMatchObject({
      id: opened.id,
      phase: "uploaded",
      received: file.length,
    });
    expect(expectOk(await transfer.stage(opened.id, ANNA))).toMatchObject({ phase: "staged" });
    expect(expectOk(await db.count(JOBS, {}))).toBe(1);
  });

  it("is kept from another user, and for another file or size another one is opened", async () => {
    const { transfer } = await harness({ maxOpenUploads: 3 });
    const opened = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    const others = [
      await transfer.createUpload(BEN, DATA.length, sha(DATA)),
      await transfer.createUpload(ANNA, DATA.length, sha(encode("x"))),
      await transfer.createUpload(ANNA, 9, sha(DATA)),
    ].map((job) => expectOk(job).id);
    expect(new Set([opened.id, ...others]).size).toBe(4);
  });

  it("is the one with the most bytes when several of the same file are open", async () => {
    const { transfer, db } = await harness();
    const opened = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    const row = expectOk(await db.findOne<JobRow>(JOBS, { id: opened.id }));
    if (row === null) throw new Error("no job row");
    const further = expectOk(await db.createOne<JobRow>(JOBS, { ...row, id: randomUUID() }));
    expectOk(await transfer.appendPart(further.id, ANNA, 0, DATA.subarray(0, 5)));
    expect(expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)))).toMatchObject({
      id: further.id,
      received: 5,
    });
  });

  it("is cancelled and replaced by another one when the blobstore has lost a part of it", async () => {
    const { transfer, blobs, keys } = await harness({ maxOpenUploads: 1 });
    const opened = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    expectOk(await transfer.appendPart(opened.id, ANNA, 0, DATA.subarray(0, 4)));
    expectOk(await transfer.appendPart(opened.id, ANNA, 1, DATA.subarray(4, 6)));
    expectOk(await blobs.remove((await keys(`transfer/uploads/${opened.id}/0-`))[0] ?? ""));
    const again = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    expect([again.id === opened.id, again.phase, again.received]).toEqual([false, "uploading", 0]);
    expect(expectOk(await transfer.job(opened.id))).toMatchObject({ phase: "cancelled", parts: 0 });
    expect(await keys("transfer/uploads/")).toEqual([]);
  });

  it.each(["while it is staged", "once it is staged"])(
    "keeps the job, and opens another upload, when its parts are gone because it is used %s",
    async (when) => {
      const { transfer, upload, blobs, rows } = await harness({ maxOpenUploads: 1 });
      const file = archive(members());
      const id = await upload(file);
      const list = blobs.list.bind(blobs);
      const remove = blobs.remove.bind(blobs);
      let again: ReturnType<typeof transfer.createUpload> | null = null;
      Object.assign(blobs, {
        list: async (prefix: string) => {
          Object.assign(blobs, { list });
          if (when === "once it is staged") expectOk(await transfer.stage(id, ANNA));
          else {
            await new Promise<void>((removed) => {
              Object.assign(blobs, {
                remove: async (key: string) => {
                  const answer = await remove(key);
                  removed();
                  await again;
                  return answer;
                },
              });
              void transfer.stage(id, ANNA);
            });
          }
          return list(prefix);
        },
      });
      again = transfer.createUpload(ANNA, file.length, sha(file));
      const other = expectOk(await again);
      expect([other.id === id, other.phase, other.received]).toEqual([false, "uploading", 0]);
      await expect.poll(async () => expectOk(await transfer.job(id))?.phase).toBe("staged");
      expect((await rows(id)).length).toBeGreaterThan(0);
    },
  );

  it("is compared with its SHA-256 when it is taken up again with every byte, but not yet compared", async () => {
    const { transfer, db } = await harness();
    const opened = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    expectOk(await transfer.appendPart(opened.id, ANNA, 0, DATA));
    expectOk(await db.updateOne<JobRow>(JOBS, opened.id, { phase: "uploading" }));
    expect(expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)))).toMatchObject({
      id: opened.id,
      phase: "uploaded",
    });
  });

  it("is not taken up again once it has expired", async () => {
    const { transfer, advance } = await harness({ uploadTtlSeconds: 60 });
    const opened = expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA)));
    advance(61_000);
    expect(expectOk(await transfer.createUpload(ANNA, DATA.length, sha(DATA))).id).not.toBe(opened.id);
  });
});

describe("an open upload that is cancelled", () => {
  it.each([
    ["still waits for parts", 5],
    ["is complete", 10],
  ])("loses its parts, makes room for another one and takes no more parts when it %s", async (_, bytes) => {
    const { transfer, keys } = await harness({ maxOpenUploads: 1 });
    const data = encode("0123456789");
    const open = expectOk(await transfer.createUpload(ANNA, data.length, sha(data)));
    expectOk(await transfer.appendPart(open.id, ANNA, 0, data.subarray(0, bytes)));
    expect(expectOk(await transfer.cancel(open.id, "import"))).toMatchObject({
      id: open.id,
      phase: "cancelled",
      parts: 0,
    });
    expect(await keys("transfer/")).toEqual([]);
    expect(expectErr(await transfer.appendPart(open.id, ANNA, 1, encode("x")), "CONFLICT").details).toMatchObject({
      reason: "phase",
      phase: "cancelled",
    });
    expect(expectOk(await transfer.createUpload(ANNA, data.length, sha(data))).id).not.toBe(open.id);
  });

  it("stays cancelled and keeps no part when a part arrives or is compared at that moment", async () => {
    for (const at of ["put", "get"] as const) {
      const { transfer, blobs, keys } = await harness();
      const data = encode("0123456789");
      const open = expectOk(await transfer.createUpload(ANNA, data.length, sha(data)));
      const original = blobs[at].bind(blobs);
      Object.assign(blobs, {
        [at]: async (key: string, bytes: Uint8Array) => {
          Object.assign(blobs, { [at]: original });
          const answer: unknown = await Reflect.apply(original, blobs, [key, bytes]);
          expectOk(await transfer.cancel(open.id));
          return answer;
        },
      });
      expect(expectErr(await transfer.appendPart(open.id, ANNA, 0, data), "CONFLICT").details, at).toEqual({
        reason: "phase",
        phase: "cancelled",
      });
      expect(expectOk(await transfer.job(open.id))?.phase, at).toBe("cancelled");
      expect(await keys("transfer/"), at).toEqual([]);
    }
  });

  it("is removed by the next sweep", async () => {
    const { transfer, advance } = await harness();
    const open = expectOk(await transfer.createUpload(ANNA, 10, sha(encode("x"))));
    expectOk(await transfer.cancel(open.id));
    advance(1);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 1 });
    expect(expectOk(await transfer.job(open.id))).toBeNull();
  });
});

describe("transfer sweep", () => {
  it.each([
    ["archive", () => archive(members())],
    [
      "JSON",
      () =>
        encode(
          JSON.stringify({
            manifest: baseManifest({ areas: { users: { count: 1 } } }),
            users: [{ id: USER, username: "clara", roles: ["editor"], active: true }],
          }),
        ),
    ],
  ])("keeps an expired upload in the %s shape that is being staged while it runs", async (_shape, file) => {
    const { transfer, upload, db, advance } = await harness({ uploadTtlSeconds: 60 });
    const id = await upload(file());
    advance(61_000);
    const createMany = db.createMany.bind(db);
    const sweeps: number[] = [];
    db.createMany = async (...args) => {
      if (sweeps.length === 0) sweeps.push(expectOk(await transfer.sweep()).removed);
      return createMany(...args);
    };
    expect(expectOk(await transfer.stage(id, ANNA)).phase).toBe("staged");
    expect(sweeps).toEqual([0]);
  });

  it("removes part blobs that no job row records, after a failed checksum and on expiry", async () => {
    const { transfer, blobs, keys, advance } = await harness({ uploadTtlSeconds: 60 });
    const failing = expectOk(await transfer.createUpload(ANNA, 4, sha(encode("abcd"))));
    expectOk(await blobs.put(`transfer/uploads/${failing.id}/0-orphan`, encode("lost")));
    expectErr(await transfer.appendPart(failing.id, ANNA, 0, encode("abce")), "VALIDATION");
    expect(await keys(`transfer/uploads/${failing.id}/`)).toEqual([]);
    const open = expectOk(await transfer.createUpload(ANNA, 10, sha(encode("x"))));
    expectOk(await blobs.put(`transfer/uploads/${open.id}/0-orphan`, encode("lost")));
    advance(61_000);
    expectOk(await transfer.sweep());
    expect(await keys("transfer/")).toEqual([]);
  });

  it("removes uploads past uploadTtlSeconds and staged jobs past jobRetentionDays, with their files", async () => {
    const { transfer, upload, keys, db, advance } = await harness({ uploadTtlSeconds: 60 });
    const open = expectOk(await transfer.createUpload(ANNA, 10, sha(encode("x"))));
    expectOk(await transfer.appendPart(open.id, ANNA, 0, encode("12345")));
    const staged = await upload(archive(members()));
    expectOk(await transfer.stage(staged, ANNA));
    advance(61_000);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 1 });
    expect(expectOk(await transfer.job(open.id))).toBeNull();
    expect(await keys(`transfer/uploads/${open.id}/`)).toEqual([]);
    advance(30 * 86_400_000);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 1 });
    expect(await keys("transfer/")).toEqual([]);
    expect(expectOk(await db.count(ENTRIES, {}))).toBe(0);
    expect(expectOk(await db.count(JOBS, {}))).toBe(0);
  });

  it("fails a running export past its expiry at the sweep, keeps its job and lets its creator start another", async () => {
    const { transfer, db, advance } = await harness({
      exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users" }],
    });
    const started = expectOk(await transfer.exporter.start(ANNA, { users: true }));
    expect(started.exportLock).toBe(ANNA);
    advance(31 * 86_400_000);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 0 });
    const failed = expectOk(await db.findOne<JobRow>(JOBS, { id: started.id }));
    expect(failed).toMatchObject({ phase: "failed", exportLock: null, failure: { reason: "expired" } });
    expect(expectOk(await transfer.exporter.start(ANNA, { users: true })).exportLock).toBe(ANNA);
  });
});

describe("what a staged or checked job tells a client", () => {
  const pagesFile = (count: number, fields: Record<string, string>) => {
    const pages = Array.from({ length: count }, (_, n) => ({
      id: randomUUID(),
      locales: { de: { title: `Seite ${n}` } },
    }));
    return encode(
      JSON.stringify({
        manifest: baseManifest({ areas: { content: { pages: { kind: "multi", locales: ["de"], fields, count } } } }),
        content: { pages },
      }),
    );
  };
  const EXPORTS = [
    { pipeline: "exportPages", read: "listPages", area: "content", collection: "pages", blockFields: ["body"] },
  ];

  it("counts every entry an import without includeBroken skips for references to nothing, past the first page of the report", async () => {
    const { transfer, upload, db } = await harness({
      routes: [
        { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
        { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
      ],
    });
    const jobId = await upload(pagesFile(1200, { title: "text" }), ANNA, 1 << 20);
    expect(expectOk(await transfer.stage(jobId, ANNA)).broken).toBeNull();
    expectOk(await transfer.check(jobId, ANNA, "migration"));
    const nowhere = { target: "media", id: randomUUID(), field: "body", via: "body", required: false };
    expectOk(
      await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId, n: { lt: 1100 } },
        { state: "settled", passes: ["check"], check: { status: "new", refs: [nowhere] } },
      ),
    );
    expectOk(
      await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId, n: { lt: 40 } },
        { check: { status: "changed", existingId: randomUUID(), refs: [nowhere] } },
      ),
    );
    expectOk(
      await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId, n: { gte: 1100 } },
        { state: "settled", passes: ["check"], check: { status: "new" } },
      ),
    );
    expectOk(await transfer.scheduler.advance());
    const checked = expectOk(await transfer.job(jobId));
    const counts = { skipped: 1060, skippedOverwrite: 1100 };
    expect(checked).toMatchObject({ phase: "checked", broken: { total: counts, areas: { "content.pages": counts } } });
    const page = expectOk(await transfer.control.report(jobId, 500, 1000));
    expect(page.items.filter((entry) => (entry.problems.broken ?? []).length > 0)).toHaveLength(100);
    expect(expectOk(await transfer.check(jobId, ANNA, "migration")).broken).toBeNull();
  });

  it("names per collection the block fields omitHiddenBlocks applies to, as the check's refusal resolves them", async () => {
    const { transfer, upload } = await harness({ exports: EXPORTS });
    const withJson = await upload(pagesFile(1, { title: "text", body: "json" }));
    expect(expectOk(await transfer.job(withJson))?.omittableBlockFields).toBeNull();
    expect(expectOk(await transfer.stage(withJson, ANNA)).omittableBlockFields).toEqual({ pages: ["body"] });
    expect(expectOk(await transfer.check(withJson, ANNA, "migration", true))).toMatchObject({
      omitHiddenBlocks: true,
      omittableBlockFields: { pages: ["body"] },
    });
    const withoutJson = await upload(pagesFile(1, { title: "text", body: "richtext" }));
    expect(expectOk(await transfer.stage(withoutJson, ANNA)).omittableBlockFields).toEqual({});
    expect(expectErr(await transfer.check(withoutJson, ANNA, "migration", true), "VALIDATION").details).toMatchObject({
      reason: "omit-hidden-blocks",
    });
    expect(expectOk(await transfer.check(withoutJson, ANNA, "migration")).omittableBlockFields).toEqual({});
  });
});
