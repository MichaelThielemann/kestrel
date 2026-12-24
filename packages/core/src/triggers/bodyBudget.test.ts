import { describe, expect, it } from "vitest";
import { BodyBudgetExceeded, createBodyBudget, type BodyLease } from "./bodyBudget.ts";
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES, readRequestBody } from "./bodyRead.ts";

const MIB = 1024 * 1024;

function limitsOf(options: { maxBodyBytes?: number; maxJsonBodyBytes?: number; maxBufferedBodyBytes?: number }): { all: number; uploads: number } {
  const limitOf = (multipart: boolean): number => {
    try {
      createBodyBudget({ ...options, setting: "limit" }).open(multipart).take(Number.MAX_SAFE_INTEGER);
    } catch (error) {
      if (error instanceof BodyBudgetExceeded) return error.use.bufferLimitBytes;
      throw error;
    }
    return Number.POSITIVE_INFINITY;
  };
  return { all: limitOf(false), uploads: limitOf(true) };
}

describe("body budget", () => {
  it("has room for eight bodies of the largest size of each kind by default", () => {
    expect(limitsOf({})).toEqual({ all: 88 * MIB, uploads: 80 * MIB });
    expect(limitsOf({ maxBodyBytes: 6 * MIB })).toEqual({ all: 56 * MIB, uploads: 48 * MIB });
    expect([DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES]).toEqual([10 * MIB, MIB]);
  });

  it("never reserves more per body without a file than maxBodyBytes", () => {
    expect(limitsOf({ maxBodyBytes: 100, maxJsonBodyBytes: 1000 })).toEqual({ all: 1600, uploads: 800 });
  });

  it("refuses a limit below maxBodyBytes and the reserve", () => {
    const options = { maxBodyBytes: 100, maxJsonBodyBytes: 10, setting: "http.maxBufferedBodyBytes" };
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: 179 })).toThrow("http.maxBufferedBodyBytes: must be at least 180 (maxBodyBytes plus 8 times maxJsonBodyBytes), got 179");
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: Number.NaN })).toThrow(/must be at least 180/);
    expect(() => createBodyBudget({ ...options, maxBufferedBodyBytes: 180 })).not.toThrow();
  });

  it("releases what a request took once, and takes nothing for a request that has ended", () => {
    const budget = createBodyBudget({ setting: "limit" });
    const first = budget.open(false);
    const second = budget.open(true);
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
    const budget = createBodyBudget({ maxBodyBytes: 100, maxJsonBodyBytes: 10, maxBufferedBodyBytes: 180, setting: "limit" });
    const lease = budget.open(true);
    lease.check(100);
    expect(budget.bufferedBytes).toBe(0);
    lease.take(60);
    expect(() => lease.check(41)).toThrow(BodyBudgetExceeded);
    expect(budget.bufferedBytes).toBe(60);
    expect(() => lease.take(41)).toThrow(expect.objectContaining({ use: { bufferedBytes: 60, bufferLimitBytes: 100, hint: "raise limit if the server has the memory for it" } }));
    expect(budget.bufferedBytes).toBe(0);
  });
});

describe("readRequestBody with a lease", () => {
  const recording = (): { lease: BodyLease; calls: string[] } => {
    const calls: string[] = [];
    return { calls, lease: { check: (bytes) => { calls.push(`check ${bytes}`); }, take: (bytes) => { calls.push(`take ${bytes}`); }, release: () => { calls.push("release"); } } };
  };

  it("checks the declared length once and takes each chunk as it arrives", async () => {
    const { lease, calls } = recording();
    await readRequestBody([new Uint8Array(3), new Uint8Array(4)], 10, "7", undefined, lease);
    expect(calls).toEqual(["check 7", "take 3", "take 4"]);
  });

  it("reads a body that runs out of room to its end and refuses it then, keeping and counting no further chunk", async () => {
    const budget = createBodyBudget({ maxBodyBytes: 100, maxJsonBodyBytes: 10, maxBufferedBodyBytes: 180, setting: "limit" });
    budget.open(true).take(90);
    const heldBefore: number[] = [];
    const chunks = async function* () {
      for (let i = 0; i < 4; i++) {
        heldBefore.push(budget.bufferedBytes);
        yield new Uint8Array(8);
      }
      heldBefore.push(budget.bufferedBytes);
    };
    await expect(readRequestBody(chunks(), 100, undefined, undefined, budget.open(true))).rejects.toThrow(BodyBudgetExceeded);
    expect(heldBefore).toEqual([90, 98, 90, 90, 90]);
  });

  it("refuses a body over the limit for one body before it asks for room", async () => {
    const { lease, calls } = recording();
    await expect(readRequestBody([new Uint8Array(3)], 10, "11", undefined, lease)).rejects.toThrow("body exceeds 10 bytes");
    await expect(readRequestBody([new Uint8Array(11)], 10, undefined, undefined, lease)).rejects.toThrow("body exceeds 10 bytes");
    expect(calls).toEqual([]);
  });
});
