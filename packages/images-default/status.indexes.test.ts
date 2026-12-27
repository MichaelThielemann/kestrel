import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createMediaDefault, type Config as MediaConfig } from "@michaelthielemann/kestrel-media-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { RETIRED, VARIANTS } from "./collections.ts";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  createImages,
  type Config,
} from "./impl.ts";
import type { Variant } from "./types.ts";

const STATUS_INDEX = declaredIndexName(VARIANTS, ["size", "state"]);
const quiet: Logger = { step() {}, info() {}, error() {} };
const MEDIA_CONFIG: MediaConfig = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 1_000_000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  trashRetentionDays: 30,
};
const size = (name: string) => ({ name, width: 32, fit: "inside" as const, format: "webp" as const, quality: 82 });
const IMAGES_CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  chunk: 2,
  staleAfterMs: 60000,
  maxAttempts: 1,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [size("card"), size("thumb"), size("unused")],
};
const blobs: Blobstore = {
  async put() {
    return ok();
  },
  async get() {
    return ok(null);
  },
  async remove() {
    return ok();
  },
  async move() {
    return ok();
  },
  async list() {
    return ok([]);
  },
};

const STATES = ["done", "pending", "planned", "error", "failed"] as const;
const STORED_SIZES = ["card", "thumb", "hero", "Zoom", "a b"];

let probe: PlanProbe;
afterEach(() => probe.stop());

async function seededImages(registered: boolean) {
  probe = probePlans();
  const media = await createMediaDefault(MEDIA_CONFIG, blobs, probe.db, quiet);
  const images = await createImages(IMAGES_CONFIG, { blobs, db: probe.db, media, logger: quiet });
  if (registered) {
    expectOk(await images.register([size("extra")]));
  }
  let n = 0;
  const rows = STORED_SIZES.flatMap((name, s) =>
    STATES.flatMap((state, t) =>
      Array.from({ length: state === "failed" ? 9 + s : s + t + 1 }, (_, i) => {
        n += 1;
        return {
          mediaId: `m${i}-${state}`,
          size: name,
          slot: `m${i}-${state}/${name}`,
          state,
          attempts: 1,
          updatedAt: (n * 37) % 1009,
          error: `failure ${n}`,
          errorCode: null,
        };
      }),
    ),
  );
  expectOk(await probe.db.createMany(VARIANTS, rows));
  expectOk(
    await probe.db.createOne(RETIRED, { mediaId: "m0", file: "gone-1.webp", slot: "m0/gone-1.webp", retiredAt: 1 }),
  );
  probe.reset();
  return images;
}

async function plainCount(declared: string[]) {
  const all = expectOk(await probe.db.findMany<Variant>(VARIANTS, {})).items;
  const counted = (name: string, ...states: string[]) =>
    all.filter((row) => row.size === name && states.includes(row.state)).length;
  const orphans = all.filter((row) => !declared.includes(row.size));
  const failed = all.filter((row) => row.state === "failed");
  return {
    sizes: declared.map((name) => [
      name,
      {
        done: counted(name, "done"),
        pending: counted(name, "pending", "planned"),
        error: counted(name, "error"),
        failed: counted(name, "failed"),
      },
    ]),
    orphaned: { sizes: [...new Set(orphans.map((row) => row.size))].sort(), variants: orphans.length },
    failedVariants: failed.length,
    recent: failed
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 20)
      .map((row) => row.error),
  };
}

describe("images/default status", () => {
  it.each([true, false])(
    "reports the numbers a plain count of the rows gives (sizes registered: %s)",
    async (registered) => {
      const images = await seededImages(registered);
      const status = expectOk(await images.status());
      const plain = await plainCount(status.sizes.map((row) => row.name));
      expect(status.sizes.map((row) => [row.name, row.variants])).toEqual(plain.sizes);
      expect(status.orphaned).toEqual(registered ? plain.orphaned : { sizes: [], variants: 0 });
      expect(status.failed.variants).toBe(plain.failedVariants);
      expect(status.failed.recent.map((row) => row.error)).toEqual(plain.recent);
    },
  );

  it("reads the variants only through the index over size and state", async () => {
    const images = await seededImages(true);
    expectOk(await images.status());
    const statements = probe.statements(VARIANTS);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) expect(statement.indexes, statement.sql).toContain(STATUS_INDEX);
  });
});
