import { describe, expect, it } from "vitest";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { storedKeys } from "./rows.ts";

const answering = (error: KestrelError): MediaFiles => boundaryCast<MediaFiles>({ file: async () => err(error) }, "host");

describe("storedKeys", () => {
  it.each([
    ["for good", "EACCES", false],
    ["for now", "EBUSY", true],
  ])("answers the failure of a store that cannot be read %s, instead of reporting the file as missing", async (_when, code, retryable) => {
    const refused = storageFailure("store: could not read the file", Object.assign(new Error("refused"), { code }));
    expect(refused.retryable).toBe(retryable);
    expect(expectErr(await storedKeys({ media: answering(refused) }, ["media:a"]), "TRANSIENT")).toBe(refused);
  });

  it("reports a file as missing when the failure is about that file", async () => {
    expect(expectOk(await storedKeys({ media: answering(failure("NOT_FOUND", "gone")) }, ["media:a"]))).toEqual(new Set());
  });
});
