import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import {
  describeFindings,
  walkFailures,
  type WalkFinding,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createMediaDefault } from "@michaelthielemann/kestrel-media-default/impl";
import mediaModule, { configSchema as mediaConfig } from "@michaelthielemann/kestrel-media-default";
import type { Renderer } from "./generate.ts";
import { createImages, whenIdle } from "./impl.ts";
import { configSchema } from "./module.ts";

const MEDIA = mediaConfig.parse({ allowedTypes: ["image/*"], publicCopy: { prefix: "site/" }, replaceOriginals: true });
const CONFIG = configSchema.parse({ publicCopy: { prefix: "site/" }, sizes: [{ name: "thumb", width: 32 }] });
const ID = "00000000-0000-4000-8000-000000000001";
const EVENTS = "test_events";
const LATER = 24 * 3_600_000;

const picture = async (background: string) => ({
  filename: "photo.jpg",
  contentType: "image/jpeg",
  data: new Uint8Array(
    await sharp({ create: { width: 64, height: 48, channels: 3, background } })
      .jpeg()
      .toBuffer(),
  ),
});
const OLD = await picture("#112233");
const NEW = await picture("#ccbbaa");

const copied: Renderer = async (data, _size, { width, height, format }) => ({
  data: data.slice(),
  width,
  height,
  format,
  ext: format,
  contentType: `image/${format}`,
});
const PIPELINE = definePipeline({ name: "replaceMedia", steps: ["media.replace", "events.emit"] });

type Stores = { blobs: ReturnType<typeof createFakeBlobstore>; db: ReturnType<typeof createFakePersistence> };

async function started({ blobs, db }: Stores, now: () => number) {
  const media = await createMediaDefault(MEDIA, blobs, db, silentLogger, now);
  const images = await createImages(CONFIG, { blobs, db, media, logger: silentLogger, render: copied }, now);
  const send = async (file: typeof NEW): Promise<boolean> => {
    const { status } = await runPipeline(
      PIPELINE,
      { params: { id: ID }, files: [{ field: "file", ...file }] },
      {
        modules: [{ module: mediaModule, instance: media }],
        steps: {
          "events.emit": async (ctx: Context) => {
            const queued = await db.createOne(EVENTS, { event: "media.replaced" });
            return isErr(queued) ? queued : ok(ctx);
          },
        },
      },
    );
    return status === 200;
  };
  const deliver = async (): Promise<boolean> => {
    const queued = await db.findMany<Document>(EVENTS, {});
    if (isErr(queued)) return false;
    for (const { id } of queued.value.items) {
      const refreshed = await images.refresh(ID);
      await whenIdle(images);
      if (isErr(refreshed) || isErr(await db.deleteOne(EVENTS, id))) return false;
    }
    return true;
  };
  const nightly = async (): Promise<void> => {
    expectOk(await media.syncPublic());
    expectOk(await media.reconcile({ delete: true }));
    expectOk(await images.resume());
    await whenIdle(images);
    expectOk(await images.syncPublic());
    await whenIdle(images);
    expectOk(await images.sync());
    await whenIdle(images);
  };
  return { media, images, send, deliver, nightly };
}

function walkReplace(repeated: boolean): Promise<WalkReport> {
  return walkFailures({
    setUp: async (faults) => {
      const blobs = createFakeBlobstore();
      const db = createFakePersistence();
      const clock = { at: 1_000_000 };
      const now = () => (clock.at += 1);
      expectOk(await db.ensureCollection(EVENTS, { event: "string" }));
      const start = (stores: Stores = { blobs, db }) => started(stores, now);
      const first = await start();
      expectOk(await first.media.uploadWithId(ID, OLD, ""));
      expectOk(await first.images.generate(ID));
      const running = await start({ blobs: faults.blobstore(blobs), db: faults.persistence(db) });
      return { blobs, clock, start, running };
    },
    operation: async ({ running }) => ({ ok: (await running.send(NEW)) && (await running.deliver()) }),
    repair: async ({ clock, start, running }, { dead }) => {
      const site = dead ? await start() : running;
      clock.at += LATER;
      if (repeated) expect(await site.send(NEW)).toBe(true);
      expect(await site.deliver()).toBe(true);
      await site.nightly();
      clock.at += LATER;
      await site.nightly();
    },
    problems: async ({ blobs }) => {
      const shown = async (key: string): Promise<string> => {
        const data = expectOk(await blobs.get(key));
        if (data === null) return "nothing";
        return Buffer.compare(data, NEW.data) === 0 ? "the new picture" : "the old picture";
      };
      const original = await shown(`media/${ID}/photo.jpg`);
      const thumb = await shown(`site/media/${ID}/variants/thumb.webp`);
      return original === thumb ? [] : [`stored is ${original}, the site shows ${thumb}`];
    },
  });
}

describe("images/default: each call to a store fails once while a picture is replaced", () => {
  const announcedAt = ({ calls }: WalkReport): number => calls.findIndex(({ target }) => target === EVENTS) + 1;

  describe("the public sizes show the stored picture once the same file is sent again", () => {
    const walked = walkReplace(true);
    const isAnnouncement = async () => {
      const at = announcedAt(await walked);
      return (finding: WalkFinding) => finding.at === at || (finding.at === at - 1 && finding.kind === "kept");
    };

    it("after a failure while the file is stored or the sizes are rendered", async () => {
      const known = await isAnnouncement();
      expect(describeFindings((await walked).findings.filter((finding) => !known(finding)))).toEqual([]);
    });

    it.fails("after the file was stored and the event was not", async () => {
      const known = await isAnnouncement();
      expect(describeFindings((await walked).findings.filter(known))).toEqual([]);
    });
  });

  it("the public sizes show the stored picture after the scheduled runs alone, once the event is stored", async () => {
    const report = await walkReplace(false);
    expect(describeFindings(report.findings.filter(({ at }) => at > announcedAt(report)))).toEqual([]);
  });
});
