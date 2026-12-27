import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { failure } from "../errors.ts";
import { QUOTA_ERRNO, quotaError } from "../../../../test-fixtures/quotaError.ts";
import {
  STORAGE_REASONS,
  storageErrorText,
  storageFailure,
  storageReasonOf,
  type StorageReason,
  wroteNothing,
} from "./storage-reason.ts";

const errorWith = (fields: Record<string, unknown>, message = "boom"): Error =>
  Object.assign(new Error(message), fields);
const answer = (name: string, status: number): Error => errorWith({ name, $metadata: { httpStatusCode: status } });

describe("storageReasonOf", () => {
  const cases: ReadonlyArray<readonly [StorageReason, string, unknown]> = [
    ["storage-access-denied", "EACCES", errorWith({ code: "EACCES" })],
    ["storage-access-denied", "EPERM", errorWith({ code: "EPERM" })],
    [
      "storage-access-denied",
      "EACCES with the number of another error",
      errorWith({ code: "EACCES", errno: QUOTA_ERRNO }),
    ],
    ["storage-access-denied", "S3 AccessDenied", answer("AccessDenied", 403)],
    ["storage-access-denied", "a 403 without a known name", answer("Forbidden", 403)],
    ["storage-access-denied", "SQLITE_PERM", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 3 })],
    ["storage-credentials-rejected", "InvalidAccessKeyId", answer("InvalidAccessKeyId", 403)],
    ["storage-credentials-rejected", "SignatureDoesNotMatch", answer("SignatureDoesNotMatch", 403)],
    ["storage-credentials-rejected", "RequestTimeTooSkewed", answer("RequestTimeTooSkewed", 403)],
    ["storage-credentials-rejected", "a client without credentials", errorWith({ name: "CredentialsProviderError" })],
    ["storage-credentials-rejected", "a 401", answer("Unauthorized", 401)],
    ["storage-credentials-expired", "ExpiredToken", answer("ExpiredToken", 400)],
    ["storage-full", "ENOSPC", errorWith({ code: "ENOSPC" })],
    ["storage-full", "EDQUOT", errorWith({ code: "EDQUOT" })],
    ["storage-full", "an exhausted quota, which Node reports as UNKNOWN", quotaError()],
    ["storage-full", "an exhausted quota, which Node reports by its number", quotaError("numbered")],
    ["storage-unknown", "the number of an exhausted quota without a code", errorWith({ errno: QUOTA_ERRNO })],
    ["storage-full", "SQLITE_FULL", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 13 })],
    ["storage-full", "QuotaExceeded", answer("QuotaExceeded", 403)],
    ["storage-full", "a 507", answer("XMinioStorageFull", 507)],
    ["storage-full", "a bucket at its MinIO quota", answer("XMinioAdminBucketQuotaExceeded", 400)],
    ["storage-name-too-long", "ENAMETOOLONG", errorWith({ code: "ENAMETOOLONG" })],
    ["storage-name-too-long", "a key above the limit of S3", answer("KeyTooLongError", 400)],
    ["storage-read-only", "EROFS", errorWith({ code: "EROFS" })],
    ["storage-read-only", "SQLITE_READONLY", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 8 })],
    ["storage-unreachable", "ECONNREFUSED", errorWith({ code: "ECONNREFUSED" })],
    ["storage-unreachable", "ENOTFOUND", errorWith({ code: "ENOTFOUND" })],
    ["storage-unreachable", "EAI_AGAIN", errorWith({ code: "EAI_AGAIN" })],
    ["storage-unreachable", "ETIMEDOUT", errorWith({ code: "ETIMEDOUT" })],
    ["storage-unreachable", "ECONNRESET", errorWith({ code: "ECONNRESET" })],
    ["storage-unreachable", "EPIPE", errorWith({ code: "EPIPE" })],
    ["storage-unreachable", "TimeoutError", errorWith({ name: "TimeoutError" })],
    ["storage-unreachable", "a 502", answer("BadGateway", 502)],
    ["storage-missing", "NoSuchBucket", answer("NoSuchBucket", 404)],
    ["storage-missing", "ENOENT", errorWith({ code: "ENOENT" })],
    ["storage-missing", "ENOTDIR", errorWith({ code: "ENOTDIR" })],
    ["storage-misconfigured", "a bucket of another region", answer("PermanentRedirect", 301)],
    ["storage-misconfigured", "a 301 without a known name", answer("Error", 301)],
    ["storage-misconfigured", "a signature for another region", answer("AuthorizationHeaderMalformed", 400)],
    ["storage-misconfigured", "a failed TLS handshake", errorWith({ code: "EPROTO" })],
    ["storage-misconfigured", "a certificate nobody vouches for", errorWith({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" })],
    ["storage-misconfigured", "a certificate of another host", errorWith({ code: "ERR_TLS_CERT_ALTNAME_INVALID" })],
    ["storage-unsupported", "NotImplemented", answer("NotImplemented", 501)],
    ["storage-unsupported", "a 501 without a known name", answer("Error", 501)],
    ["storage-busy", "EBUSY", errorWith({ code: "EBUSY" })],
    ["storage-busy", "EMFILE", errorWith({ code: "EMFILE" })],
    ["storage-busy", "SlowDown", answer("SlowDown", 503)],
    ["storage-busy", "OperationAborted", answer("OperationAborted", 409)],
    ["storage-busy", "a 429", answer("TooManyRequests", 429)],
    ["storage-busy", "a 500", answer("InternalError", 500)],
    ["storage-busy", "an error the client marks as retryable", errorWith({ $retryable: { throttling: true } })],
    ["storage-busy", "SQLITE_BUSY", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 5 })],
    ["storage-busy", "SQLITE_LOCKED", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 6 })],
    ["storage-io-failed", "EIO", errorWith({ code: "EIO" })],
    ["storage-io-failed", "SQLITE_IOERR", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 10 })],
    ["storage-io-failed", "SQLITE_IOERR_READ", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 266 })],
    ["storage-io-failed", "SQLITE_IOERR_SHORT_READ", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 522 })],
    ["storage-io-failed", "SQLITE_IOERR_WRITE", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 778 })],
    ["storage-io-failed", "SQLITE_IOERR_FSYNC", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 1034 })],
    ["storage-io-failed", "SQLITE_IOERR_TRUNCATE", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 1546 })],
    ["storage-damaged", "SQLITE_IOERR_DATA", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 8202 })],
    ["storage-damaged", "SQLITE_IOERR_CORRUPTFS", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 8458 })],
    ["storage-damaged", "SQLITE_CORRUPT", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 11 })],
    ["storage-damaged", "SQLITE_CORRUPT_VTAB", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 267 })],
    ["storage-damaged", "SQLITE_NOTADB", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 26 })],
    ["storage-unknown", "an error without a sign", errorWith({})],
    ["storage-unknown", "an unmapped errno", errorWith({ code: "ELOOP" })],
    [
      "storage-unknown",
      "a code without a reason with the number of another error",
      errorWith({ code: "ELOOP", errno: QUOTA_ERRNO }),
    ],
    ["storage-unknown", "a number the system has no name for", errorWith({ code: "UNKNOWN", errno: -4094 })],
    ["storage-unknown", "a SQLite constraint", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 19 })],
    ["storage-unknown", "something that is no object", "boom"],
    ["storage-unknown", "nothing", undefined],
  ];

  it.each(cases)("answers %s for %s", (reason, _what, cause) => {
    expect(storageReasonOf(cause)).toBe(reason);
  });

  it("covers every reason", () => {
    expect(new Set(cases.map(([reason]) => reason))).toEqual(new Set(Object.keys(STORAGE_REASONS)));
  });

  it("finds the cause behind the errors wrapped around it", () => {
    const wrapped = new Error("outer", {
      cause: failure("INTERNAL", "middle", { cause: errorWith({ code: "ENOSPC" }) }),
    });
    expect(storageReasonOf(wrapped)).toBe("storage-full");
  });

  it("takes a reason a provider set over every sign in the chain", () => {
    const named = failure("TRANSIENT", "other store: write refused", {
      details: { reason: "storage-read-only" },
      cause: errorWith({ code: "EACCES" }),
    });
    expect(storageReasonOf(named)).toBe("storage-read-only");
    expect(storageReasonOf(errorWith({ code: "EACCES", cause: named }))).toBe("storage-read-only");
  });

  it("ignores a reason that is not in the list", () => {
    expect(
      storageReasonOf(
        failure("TRANSIENT", "scope", { details: { reason: "scope-timeout" }, cause: errorWith({ code: "ENOSPC" }) }),
      ),
    ).toBe("storage-full");
    expect(storageReasonOf(failure("TRANSIENT", "scope", { details: { reason: "toString" } }))).toBe("storage-unknown");
  });

  it("ends on a chain that leads back to itself", () => {
    const loop = errorWith({});
    loop.cause = new Error("inner", { cause: loop });
    expect(storageReasonOf(loop)).toBe("storage-unknown");
  });
});

describe("STORAGE_REASONS", () => {
  it("lets only a busy store, an unreachable one and an expired key be tried again", () => {
    const retryable = Object.entries(STORAGE_REASONS)
      .filter(([, info]) => info.retryable)
      .map(([reason]) => reason);
    expect(retryable.sort()).toEqual(["storage-busy", "storage-credentials-expired", "storage-unreachable"]);
  });

  it("says in the text, which reaches every reader, what a failure means for the stored data", () => {
    expect(STORAGE_REASONS["storage-io-failed"].text).toBe("read or write failed; the stored data may be intact");
    expect(STORAGE_REASONS["storage-damaged"].text).toBe("storage damaged; part of the stored data may be unreadable");
    expect(
      storageFailure("store: could not write", errorWith({ code: "ERR_SQLITE_ERROR", errcode: 778 })).message,
    ).toBe("store: could not write: read or write failed; the stored data may be intact");
  });

  it("keeps the hint to the fix: no word on the data or on work that goes on, and no restore", () => {
    const hints = Object.values(STORAGE_REASONS).flatMap(({ hint }) => (hint === undefined ? [] : [hint]));
    expect(hints.filter((hint) => /\b(data|work|restore|backup|intact|lost)\b/.test(hint))).toEqual([]);
    expect(STORAGE_REASONS["storage-io-failed"].hint).toMatch(
      /^free space or raise the quota;.*disk;.*PRAGMA integrity_check/,
    );
  });

  it("gives every known reason a hint and the unknown one none", () => {
    const silent = Object.entries(STORAGE_REASONS)
      .filter(([, info]) => info.hint === undefined)
      .map(([reason]) => reason);
    expect(silent).toEqual(["storage-unknown"]);
  });
});

describe("storageErrorText", () => {
  it("puts the cause in front of a message that names none", () => {
    expect(storageErrorText(quotaError())).toBe("no space left (UNKNOWN: unknown error, write)");
    expect(storageErrorText(quotaError("numbered", "open 'a.txt'"))).toBe(
      `no space left (Unknown system error ${QUOTA_ERRNO}: Unknown system error ${QUOTA_ERRNO}, open 'a.txt')`,
    );
  });

  it("keeps the message of an error with a number as its code, such as that of a time limit that ran out", async () => {
    const signal = AbortSignal.timeout(1);
    await expect.poll(() => signal.aborted).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    const thrown = [signal.reason, aborted.signal.reason].map((reason) => boundaryCast<DOMException>(reason, "host"));
    expect(thrown.map(({ name, code }) => [name, code])).toEqual([
      ["TimeoutError", 23],
      ["AbortError", 20],
    ]);
    expect(thrown.map(storageErrorText)).toEqual([
      "The operation was aborted due to timeout",
      "This operation was aborted",
    ]);
    expect(thrown.map(storageReasonOf)).toEqual(["storage-unreachable", "storage-unreachable"]);
  });

  it("answers the message of a failure a module returned", () => {
    expect(storageErrorText(storageFailure("store: could not write the file", quotaError()))).toBe(
      "store: could not write the file: no space left",
    );
    expect(storageErrorText(failure("NOT_FOUND", "no backup at backups/kestrel.db"))).toBe(
      "no backup at backups/kestrel.db",
    );
  });

  it("keeps the message of every other error, and the text of what is none", () => {
    expect(storageErrorText(errorWith({ code: "ENOSPC" }, "ENOSPC: no space left on device, write"))).toBe(
      "ENOSPC: no space left on device, write",
    );
    expect(storageErrorText(errorWith({ code: "UNKNOWN", errno: -4094 }, "UNKNOWN: unknown error, write"))).toBe(
      "UNKNOWN: unknown error, write",
    );
    expect(storageErrorText(new Error("saving failed", { cause: quotaError() }))).toBe("saving failed");
    expect(storageErrorText("boom")).toBe("boom");
  });
});

describe("storageFailure", () => {
  it("names an exhausted quota behind a call, with the fix", () => {
    const failed = storageFailure(
      "store: could not write the file",
      new Error("outer", { cause: quotaError("numbered") }),
      { call: 'write "a.txt"' },
    );
    expect(failed).toMatchObject({
      message: "store: could not write the file: no space left",
      retryable: false,
      details: { reason: "storage-full" },
      hint: "free space or raise the quota",
    });
  });

  it("answers TRANSIENT with the reason, its text, its hint and the original error", () => {
    const cause = errorWith({ code: "EACCES" }, "EACCES: permission denied, open '/srv/blobs/a.txt'");
    expect(storageFailure("store: could not write the file", cause)).toEqual({
      code: "TRANSIENT",
      status: 503,
      message: "store: could not write the file: access denied",
      retryable: false,
      details: { reason: "storage-access-denied" },
      cause,
      hint: STORAGE_REASONS["storage-access-denied"].hint,
    });
  });

  it("marks a store that may answer later as retryable", () => {
    expect(storageFailure("store: could not list", errorWith({ code: "ECONNREFUSED" }))).toMatchObject({
      retryable: true,
      details: { reason: "storage-unreachable" },
    });
  });

  it("puts the reason beside the details of the caller and does not let them replace it", () => {
    expect(
      storageFailure("restore: could not write the image", errorWith({ code: "ENOSPC" }), {
        details: { bytes: 7, reason: "other" },
      }).details,
    ).toEqual({ bytes: 7, reason: "storage-full" });
  });

  it("names the failed call and its object in the log data only", () => {
    const cause = errorWith({ name: "AccessDenied", $metadata: { httpStatusCode: 403, attempts: 1 } }, "Access Denied");
    const error = storageFailure("store: could not write the file", cause, { call: 'PutObject "media/a.jpg"' });
    expect(errorData(error)).toMatchObject({
      error: "store: could not write the file: access denied",
      cause: 'PutObject "media/a.jpg": AccessDenied: Access Denied',
      reason: "storage-access-denied",
    });
    expect(JSON.stringify({ message: error.message, details: error.details, hint: error.hint })).not.toContain(
      "media/a.jpg",
    );
    expect(storageReasonOf(error)).toBe("storage-access-denied");
    expect(wroteNothing(error)).toBe(true);
  });

  it("carries no hint when the cause is unknown", () => {
    const error = storageFailure("store: could not list", new Error("boom"));
    expect(error).toMatchObject({ message: "store: could not list: cause unknown", retryable: false });
    expect(error).not.toHaveProperty("hint");
  });
});

describe("wroteNothing", () => {
  const refused = (reason: StorageReason, attempts?: number) =>
    failure("TRANSIENT", "store: could not write", {
      details: { reason },
      cause: errorWith({ $metadata: { httpStatusCode: 403, ...(attempts === undefined ? {} : { attempts }) } }),
    });
  const reasons = boundaryCast<StorageReason[]>(Object.keys(STORAGE_REASONS), "host");

  it("holds only for a single attempt that was refused before the first byte", () => {
    expect(reasons.filter((reason) => wroteNothing(refused(reason, 1))).sort()).toEqual([
      "storage-access-denied",
      "storage-credentials-rejected",
      "storage-missing",
      "storage-name-too-long",
      "storage-read-only",
    ]);
  });

  it("does not hold when an attempt before the refused one may have written", () => {
    expect(reasons.filter((reason) => wroteNothing(refused(reason, 2)))).toEqual([]);
    const outer = errorWith({ $metadata: { attempts: 1 }, cause: refused("storage-access-denied", 3) });
    expect(wroteNothing(outer)).toBe(false);
  });

  it("does not hold when nothing says how many attempts there were", () => {
    expect(reasons.filter((reason) => wroteNothing(refused(reason)))).toEqual([]);
    expect(
      wroteNothing(failure("TRANSIENT", "store: could not write", { details: { reason: "storage-access-denied" } })),
    ).toBe(false);
    expect(wroteNothing(errorWith({ code: "EACCES", syscall: "connect" }))).toBe(false);
  });

  it.each(["EACCES", "EPERM", "EROFS", "ENOENT", "ENAMETOOLONG"])(
    "holds for %s of a call on a file, which is made once",
    (code) => {
      expect(
        wroteNothing(
          storageFailure("store: could not write", errorWith({ code, syscall: "open", path: "/srv/blobs/a.txt" })),
        ),
      ).toBe(true);
    },
  );

  it("does not hold for an error that says nothing about its cause", () => {
    expect(wroteNothing(new Error("boom"))).toBe(false);
  });
});
