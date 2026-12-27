import { describe, expect, it } from "vitest";
import { BodyBudgetExceeded, createBodyBudget, type BodyLease, type BodyPot } from "./bodyBudget.ts";
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES, readRequestBody } from "./bodyRead.ts";

const MIB = 1024 * 1024;

function limitsOf(options: {
  maxBodyBytes?: number;
  maxJsonBodyBytes?: number;
  maxBufferedBodyBytes?: number;
}): Record<BodyPot, number> {
  const limitOf = (pot: BodyPot): number => {
    try {
      createBodyBudget({ ...options, setting: "limit" })
        .open(pot)
        .take(Number.MAX_SAFE_INTEGER);
    } catch (error) {
      if (error instanceof BodyBudgetExceeded) return error.use.bufferLimitBytes;
      throw error;
    }
    return Number.POSITIVE_INFINITY;
  };
  return { files: limitOf("files"), json: limitOf("json") };
}

describe("body budget", () => {
  it("has room for eight uploads and four JSON bodies of the largest size by default", () => {
    expect(limitsOf({})).toEqual({ files: 80 * MIB, json: 4 * MIB });
    expect(limitsOf({ maxBodyBytes: 6 * MIB })).toEqual({ files: 48 * MIB, json: 4 * MIB });
    expect([DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES]).toEqual([10 * MIB, MIB]);
  });

  it("gives what another limit adds or takes away to the uploads alone", () => {
    expect(limitsOf({ maxBufferedBodyBytes: 200 * MIB })).toEqual({ files: 196 * MIB, json: 4 * MIB });
    expect(limitsOf({ maxBufferedBodyBytes: 14 * MIB })).toEqual({ files: 10 * MIB, json: 4 * MIB });
  });

  it("never sets aside more per JSON body than maxBodyBytes", () => {
    expect(limitsOf({ maxBodyBytes: 100, maxJsonBodyBytes: 1000 })).toEqual({ files: 800, json: 400 });
  });

  it("refuses a limit below maxBodyBytes and the part for JSON", () => {
    const options = { maxBodyBytes: 100, maxJsonBodyBytes: 10, setting: "http.maxBufferedBodyBytes" };
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: 139 })).toThrow(
      "http.maxBufferedBodyBytes: must be at least 140 (maxBodyBytes plus 4 times maxJsonBodyBytes), got 139",
    );
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: Number.NaN })).toThrow(/must be at least 140/);
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: 140 })).not.toThrow();
  });

  it("releases what a request took once, and takes nothing for a request that has ended", () => {
    const budget = createBodyBudget({ setting: "limit" });
    const first = budget.open("json");
    const second = budget.open("files");
    first.take(10);
    second.take(5);
    first.release();
    first.release();
    expect(budget.bufferedBytes).toBe(5);
    expect(() => first.take(1)).toThrow("the request of this body has ended");
    second.release();
    expect(budget.bufferedBytes).toBe(0);
  });

  it("claims nothing for a declared length and gives back what a body has taken once its next bytes do not fit", () => {
    const budget = createBodyBudget({
      maxBodyBytes: 100,
      maxJsonBodyBytes: 10,
      maxBufferedBodyBytes: 140,
      setting: "limit",
    });
    const lease = budget.open("files");
    lease.check(100);
    expect(budget.bufferedBytes).toBe(0);
    lease.take(60);
    expect(() => lease.check(41)).toThrow(BodyBudgetExceeded);
    expect(budget.bufferedBytes).toBe(60);
    expect(() => lease.take(41)).toThrow(
      expect.objectContaining({
        use: {
          pot: "files",
          bufferedBytes: 60,
          bufferLimitBytes: 100,
          hint: "raise limit if the server has the memory for it",
        },
      }),
    );
    expect(budget.bufferedBytes).toBe(0);
  });

  it("moves the bytes of a field from the uploads to the JSON bodies, and gives back both", () => {
    const budget = createBodyBudget({ maxBodyBytes: 100, maxJsonBodyBytes: 10, setting: "limit" });
    const upload = budget.open("files");
    upload.take(100);
    upload.moveToJson(30);
    expect(budget.bufferedBytes).toBe(100);
    budget.open("files").take(730);
    expect(() => budget.open("files").check(1)).toThrow(BodyBudgetExceeded);
    expect(() => budget.open("json").check(11)).toThrow(BodyBudgetExceeded);
    upload.release();
    expect(budget.bufferedBytes).toBe(730);
    expect(() => budget.open("json").check(40)).not.toThrow();
    const over = budget.open("files");
    over.take(70);
    budget.open("json").take(40);
    expect(() => over.moveToJson(1)).toThrow(
      expect.objectContaining({
        use: {
          pot: "json",
          bufferedBytes: 40,
          bufferLimitBytes: 40,
          hint: "the limit is 4 times maxJsonBodyBytes; raise maxJsonBodyBytes if the server has the memory for it",
        },
      }),
    );
    expect(budget.bufferedBytes).toBe(770);
  });

  it("counts a field whose bytes the lease never took in the JSON part only, and gives the uploads no room for it", () => {
    const budget = createBodyBudget({ maxBodyBytes: 100, maxJsonBodyBytes: 10, setting: "limit" });
    const unread = budget.open("files");
    unread.moveToJson(30);
    expect(budget.bufferedBytes).toBe(30);
    budget.open("files").take(796);
    expect(() => budget.open("files").check(5)).toThrow(
      expect.objectContaining({
        use: {
          pot: "files",
          bufferedBytes: 796,
          bufferLimitBytes: 800,
          hint: "raise limit if the server has the memory for it",
        },
      }),
    );
    unread.release();
    expect(budget.bufferedBytes).toBe(796);
    const partly = budget.open("files");
    partly.take(4);
    partly.moveToJson(10);
    expect(budget.bufferedBytes).toBe(806);
    expect(() => budget.open("files").check(5)).toThrow(BodyBudgetExceeded);
    expect(() => budget.open("files").check(4)).not.toThrow();
    partly.release();
    expect(budget.bufferedBytes).toBe(796);
  });
});

describe("readRequestBody with a lease", () => {
  const recording = (): { lease: BodyLease; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      lease: {
        check: (bytes) => {
          calls.push(`check ${bytes}`);
        },
        take: (bytes) => {
          calls.push(`take ${bytes}`);
        },
        moveToJson: () => undefined,
        release: () => {
          calls.push("release");
        },
      },
    };
  };

  it("checks the declared length once and takes each chunk as it arrives", async () => {
    const { lease, calls } = recording();
    await readRequestBody([new Uint8Array(3), new Uint8Array(4)], 10, "7", undefined, lease);
    expect(calls).toEqual(["check 7", "take 3", "take 4"]);
  });

  it("reads a body that runs out of room to its end and refuses it then, keeping and counting no further chunk", async () => {
    const budget = createBodyBudget({
      maxBodyBytes: 100,
      maxJsonBodyBytes: 10,
      maxBufferedBodyBytes: 140,
      setting: "limit",
    });
    budget.open("files").take(90);
    const heldBefore: number[] = [];
    const chunks = async function* () {
      for (let i = 0; i < 4; i++) {
        heldBefore.push(budget.bufferedBytes);
        yield new Uint8Array(8);
      }
      heldBefore.push(budget.bufferedBytes);
    };
    await expect(readRequestBody(chunks(), 100, undefined, undefined, budget.open("files"))).rejects.toThrow(
      BodyBudgetExceeded,
    );
    expect(heldBefore).toEqual([90, 98, 90, 90, 90]);
  });

  it("refuses a body over the limit for one body before it asks for room", async () => {
    const { lease, calls } = recording();
    await expect(readRequestBody([new Uint8Array(3)], 10, "11", undefined, lease)).rejects.toThrow(
      "body exceeds 10 bytes",
    );
    await expect(readRequestBody([new Uint8Array(11)], 10, undefined, undefined, lease)).rejects.toThrow(
      "body exceeds 10 bytes",
    );
    expect(calls).toEqual([]);
  });

  it("keeps the refusal of a body that ran out of room when its rest fails, unless the body is too large for any request", async () => {
    const readFull = (rest: () => Uint8Array): Promise<Buffer> => {
      const budget = createBodyBudget({
        maxBodyBytes: 100,
        maxJsonBodyBytes: 10,
        maxBufferedBodyBytes: 140,
        setting: "limit",
      });
      budget.open("files").take(95);
      const chunks = async function* () {
        yield new Uint8Array(8);
        yield rest();
      };
      return readRequestBody(chunks(), 100, undefined, undefined, budget.open("files"));
    };
    await expect(
      readFull(() => {
        throw new Error("aborted");
      }),
    ).rejects.toThrow(BodyBudgetExceeded);
    await expect(readFull(() => new Uint8Array(100))).rejects.toThrow("body exceeds 100 bytes");
  });
});

describe("readRequestBody", () => {
  it("takes a timeout beyond the longest timer of Node as no earlier end", async () => {
    const slow = async function* () {
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield new Uint8Array(3);
    };
    expect(await readRequestBody(slow(), 10, undefined, Number.MAX_SAFE_INTEGER)).toHaveLength(3);
  });

  it("joins small and large chunks in their order", async () => {
    const sizes = [1, 2000, 1023, 1, 1024, 5, 70_000, 3, 900, 900, 900];
    let next = 0;
    const chunks = sizes.map((size) => Uint8Array.from({ length: size }, () => next++ % 251));
    expect(Buffer.concat(chunks).equals(await readRequestBody(chunks, 100_000))).toBe(true);
    expect(await readRequestBody([], 10)).toHaveLength(0);
  });
});
