import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import {
  describeFindings,
  walkFailures,
  type Reported,
  type WalkFinding,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { COLLECTION, createMediaDefault, type Media, type MediaItem } from "./impl.ts";
import { configSchema } from "./module.ts";

const CONFIG = configSchema.parse({
  allowedTypes: ["*"],
  maxBytes: 1000,
  publicCopy: { prefix: "site/" },
  replaceOriginals: true,
  stripImageMetadata: true,
});
const ID = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const IMAGE = "00000000-0000-4000-8000-000000000003";
const BOTH = [ID, SECOND];

const pdf = (text: string) => ({
  filename: `${text}.pdf`,
  contentType: "application/pdf",
  data: new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`),
});
const chunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
};
const PNG_WITH_COMMENT = {
  filename: "photo.png",
  contentType: "image/png",
  data: new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", Buffer.from([0, 0, 0, 16, 0, 0, 0, 8, 8, 2, 0, 0, 0])),
      chunk("tEXt", Buffer.from("Comment\0taken at home")),
      chunk("IDAT", Buffer.from([1, 2, 3, 4])),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  ),
};
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

type Run = (media: Media) => Promise<Reported>;
interface Operation {
  run: Run;
  before?: Run;
  oneFolder?: boolean;
}

const replace: Operation = { run: (media) => media.replace(ID, pdf("newer")) };
const renameFolder: Operation = { run: (media) => media.renameFolder("docs", "papers"), oneFolder: true };
const stripStored: Operation = {
  run: (media) => media.stripStored(),
  before: (media) => media.uploadWithId(IMAGE, PNG_WITH_COMMENT, "photos"),
};
const OPERATIONS: Record<string, Operation> = {
  "an upload": { run: (media) => media.upload(pdf("other"), "docs") },
  "a move of a file to another folder": { run: (media) => media.update(ID, { folder: "papers" }) },
  "a move to the trash": { run: (media) => media.trash(BOTH) },
  "a restore from the trash": { run: (media) => media.restore(BOTH), before: (media) => media.trash(BOTH) },
  "a purge": { run: (media) => media.purge(BOTH), before: (media) => media.trash(BOTH) },
  "a removal": { run: (media) => media.remove(ID) },
  "a move of a folder to the trash": { run: (media) => media.trashFolder("docs") },
  "a removal of a folder": { run: (media) => media.removeFolder("docs") },
};

async function whole(answer: Promise<Reported>): Promise<Reported> {
  const reported = await answer;
  const value: unknown = "value" in reported ? reported.value : null;
  const unfinished =
    typeof value === "object" &&
    value !== null &&
    ["failed", "copyFailed"].some((list) => {
      const named: unknown = Reflect.get(value, list);
      return Array.isArray(named) && named.length > 0;
    });
  return { ok: reported.ok && !unfinished };
}

async function walk({ run, before, oneFolder }: Operation, then?: Run): Promise<WalkFinding[]> {
  const { findings } = await walkFailures({
    setUp: async (faults) => {
      const blobs = createFakeBlobstore();
      const db = createFakePersistence();
      const clock = { at: 1_000_000 };
      const now = () => (clock.at += 1);
      const keeping = await createMediaDefault({ ...CONFIG, stripImageMetadata: false }, blobs, db, silentLogger, now);
      expectOk(await keeping.uploadWithId(ID, pdf("old"), "docs"));
      expectOk(await keeping.uploadWithId(SECOND, pdf("second"), "docs"));
      await before?.(keeping);
      const start = (onBlobs = blobs, onDb = db) => createMediaDefault(CONFIG, onBlobs, onDb, silentLogger, now);
      return { blobs, db, clock, start, media: await start(faults.blobstore(blobs), faults.persistence(db)) };
    },
    operation: ({ media }) => whole(run(media)),
    repair: async ({ clock, start, media: running }, { dead }) => {
      clock.at += 2 * CONFIG.uploadStaleAfterMs;
      const media = dead ? await start() : running;
      await then?.(media);
      expectOk(await media.syncPublic());
      expectOk(await media.reconcile({ delete: true }));
    },
    problems: async ({ blobs, db }) => {
      const found: string[] = [];
      const rows = expectOk(await db.findMany<MediaItem>(COLLECTION, {})).items;
      for (const row of rows) {
        const copy = expectOk(await blobs.get(`site/media/${row.id}/${row.key.split("/").at(-1)}`));
        const original = expectOk(await blobs.get(row.key));
        if (row.status === "ready" || row.status === "trashed") {
          if (original === null || sha(original) !== row.checksum)
            found.push(`${row.status}: the original is not the recorded file`);
        } else if (row.status !== "failed") found.push(`the row stays ${row.status}`);
        if (row.status === "ready") {
          if (copy === null || sha(copy) !== row.checksum)
            found.push("ready: the public copy is not the recorded file");
        } else if (copy !== null) found.push(`${row.status}: a public copy is left`);
      }
      const folderOf = (id: string) => rows.find((row) => row.id === id && row.status === "ready")?.folder;
      if (oneFolder && folderOf(ID) !== folderOf(SECOND)) found.push("the files of one folder are in two");
      for (const { key } of expectOk(await blobs.list("")))
        if (!rows.some(({ id }) => key.includes(`/${id}/`))) found.push(`no row for ${key}`);
      return found;
    },
  });
  return findings;
}

const lines = async (walked: Promise<WalkFinding[]>, of: (finding: WalkFinding) => boolean): Promise<string[]> =>
  describeFindings((await walked).filter(of));

describe("media/default: each call to a store fails once", () => {
  describe.each(Object.entries(OPERATIONS))("%s", (_name, operation) => {
    it("leaves each file whole once it is repeated", async () => {
      expect(describeFindings(await walk(operation, operation.run))).toEqual([]);
    });

    it("leaves each file whole after the scheduled runs alone", async () => {
      expect(describeFindings(await walk(operation))).toEqual([]);
    });
  });

  it("a removal of the metadata of stored pictures leaves each file whole once it is repeated", async () => {
    expect(describeFindings(await walk(stripStored, stripStored.run))).toEqual([]);
  });

  describe("a replace", () => {
    it("leaves the file whole once it is repeated", async () => {
      expect(describeFindings(await walk(replace, replace.run))).toEqual([]);
    });

    describe.each([
      ["after the scheduled runs alone", undefined],
      ["once the earlier file is sent again", (media: Media) => media.replace(ID, pdf("old"))],
    ] as const)("%s", (_repair, then) => {
      const walked = walk(replace, then);
      const isMixed = ({ problem }: WalkFinding) => problem.startsWith("ready: ");

      it("leaves the file whole when a call was carried out and its answer was lost, and leaves nothing else", async () => {
        expect(await lines(walked, (finding) => finding.kind === "kept" || !isMixed(finding))).toEqual([]);
      });

      it.fails("leaves the file whole when the claim could not be read", async () => {
        expect(await lines(walked, (finding) => finding.kind === "refused" && isMixed(finding))).toEqual([]);
      });

      it.fails("leaves the file whole when the process ended", async () => {
        expect(await lines(walked, (finding) => finding.kind === "dead" && isMixed(finding))).toEqual([]);
      });

      it.fails("leaves the file whole when the store completes an upload after it reported a failure", async () => {
        expect(await lines(walked, (finding) => finding.kind === "late" && isMixed(finding))).toEqual([]);
      });
    });
  });

  describe("a rename of a folder", () => {
    describe.each([
      ["once it is repeated", renameFolder.run],
      ["after the scheduled runs alone", undefined],
    ] as const)("%s", (_repair, then) => {
      const walked = walk(renameFolder, then);
      const isSplit = ({ problem }: WalkFinding) => problem === "the files of one folder are in two";

      it("leaves each file whole", async () => {
        expect(await lines(walked, (finding) => !isSplit(finding))).toEqual([]);
      });

      it.fails("leaves all files in one folder", async () => {
        expect(await lines(walked, isSplit)).toEqual([]);
      });
    });
  });
});
