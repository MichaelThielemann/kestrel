import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { blobKeyTemplates, type BlobKeyTemplate } from "./blobKeys.ts";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const IMAGE = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const PNG = Uint8Array.from({ length: 300 }, (_, index) => (index * 7) % 251);

function matcherOf(template: BlobKeyTemplate): RegExp {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = template.pattern
    .split(/(\{[^}]+\})/)
    .map((part) => (part.startsWith("{") ? "[^/]+" : escape(part)))
    .join("");
  return new RegExp(`^${escape(template.prefix)}${body}$`);
}

function archiveFile(): Uint8Array {
  const members: Record<string, Uint8Array> = {
    "media.jsonl": encode(
      `${JSON.stringify({ id: IMAGE, file: "files/0", filename: "garden.png", folder: "", contentType: "image/png", checksum: sha(PNG), provenance: null, locales: {} })}\n`,
    ),
    "files/0": PNG,
  };
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "7.0.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { media: { count: 1 } },
    members: Object.fromEntries(
      Object.entries(members).map(([name, data]) => [name, { sha256: sha(data), bytes: data.length }]),
    ),
  };
  return zipSync({ "manifest.json": encode(JSON.stringify(manifest)), ...members });
}

describe("the blob key templates of transfer/default", () => {
  it.each([
    ["the default prefix", {}],
    ["another prefix", { prefix: "staging/transfer/" }],
  ])("match every key an upload in parts and a staged import write, one template each, with %s", async (_, input) => {
    const config = configSchema.parse(input);
    const blobs = createFakeBlobstore();
    const transfer = await createTransferDefault(config, {
      db: createFakePersistence(),
      blobs,
      events: { emit: async () => {}, on: () => () => {} },
      now: () => 1_000_000,
    });
    const file = archiveFile();
    const staged = expectOk(await transfer.createUpload("user-anna", file.length, sha(file)));
    expectOk(await transfer.appendPart(staged.id, "user-anna", 0, file));
    expectOk(await transfer.stage(staged.id, "user-anna"));
    const open = expectOk(await transfer.createUpload("user-anna", file.length, sha(file)));
    expectOk(await transfer.appendPart(open.id, "user-anna", 0, file.subarray(0, 100)));

    const templates = blobKeyTemplates(input);
    const keys = expectOk(await blobs.list(config.prefix)).map((blob) => blob.key);
    const hits = new Map<string, number>();
    for (const key of keys) {
      const matching = templates.filter((template) => matcherOf(template).test(key)).map((template) => template.name);
      expect(matching, key).toHaveLength(1);
      hits.set(matching[0]!, (hits.get(matching[0]!) ?? 0) + 1);
    }
    expect(Object.fromEntries(hits)).toEqual({ "part of an uploaded file": 1, "media file staged by an import": 1 });
    expect(keys.every((key) => key.startsWith(config.prefix))).toBe(true);
  });

  it("tells a part of an export archive from a part of an upload by its extra segment", () => {
    const [upload, exported] = blobKeyTemplates({}).map(matcherOf);
    const part = "transfer/uploads/6b1f0c4e-2a3d-4e5f-8a9b-0c1d2e3f4a5b/0-9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    const archivePart =
      "transfer/uploads/6b1f0c4e-2a3d-4e5f-8a9b-0c1d2e3f4a5b/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d/0-9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    expect([upload?.test(part), exported?.test(part)]).toEqual([true, false]);
    expect([upload?.test(archivePart), exported?.test(archivePart)]).toEqual([false, true]);
  });
});
