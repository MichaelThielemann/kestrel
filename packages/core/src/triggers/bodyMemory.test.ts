import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "../cast.ts";
import { silentLogger, type Logger } from "../logger.ts";
import type { Runner } from "../runner.ts";
import { DEFAULT_MAX_JSON_BODY_BYTES, readRequestBody } from "./bodyRead.ts";
import { createHttpServer, parseRoute } from "./http.ts";

const MIB = 1024 * 1024;

setFlagsFromString("--expose-gc");
const collectGarbage = boundaryCast<() => void>(runInNewContext("gc"), "host");

function usedMemory(): number {
  collectGarbage();
  collectGarbage();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

function listOfEmptyObjects(bytes: number): string {
  const items = Math.floor((bytes - '{"items":[]}'.length + 1) / 3);
  return `{"items":[${Array.from({ length: items }, () => "{}").join(",")}]}`;
}

function chainOfSparseObjects(bytes: number): string {
  const depth = Math.floor((bytes - '{"items":0}'.length) / '{"34":}'.length);
  return `{"items":${'{"34":'.repeat(depth)}0${"}".repeat(depth)}}`;
}

const contents: Array<[string, string, number, number]> = [
  ["lists of empty objects", listOfEmptyObjects(DEFAULT_MAX_JSON_BODY_BYTES), 15, 25],
  ["nested objects with the key 34", chainOfSparseObjects(DEFAULT_MAX_JSON_BODY_BYTES), 40, 52],
];

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function serve(run: Runner, logger: Logger): Promise<string> {
  const server = createHttpServer([parseRoute("POST /notes", "createNote")], run, logger);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stop = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return `http://127.0.0.1:${boundaryCast<AddressInfo>(server.address(), "host").port}/notes`;
}

describe("memory of the request bodies a server holds", () => {
  it.each(contents)(
    "stays within the measured factor of the part for JSON while more requests than fit send %s",
    async (_name, body, least, most) => {
      const running: Array<() => void> = [];
      let finished = false;
      const url = await serve(async (_pipeline, input) => {
        if (!finished) await new Promise<void>((resolve) => running.push(resolve));
        return { runId: "run-1", status: 200, result: { arrived: input.payload?.items !== undefined } };
      }, silentLogger);
      const before = usedMemory();
      const statuses: number[] = [];
      const requests = Array.from({ length: 24 }, async () => {
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
        statuses.push(response.status);
        await response.arrayBuffer();
      });
      await vi.waitFor(() => expect([running.length, statuses.length]).toEqual([4, 20]), { timeout: 30_000 });
      const grown = usedMemory() - before;
      expect(statuses.every((status) => status === 503)).toBe(true);
      expect(grown).toBeGreaterThan(least * 4 * MIB);
      expect(grown).toBeLessThan(most * 4 * MIB);
      finished = true;
      for (const finish of running) finish();
      await Promise.all(requests);
      expect(statuses.filter((status) => status === 200)).toHaveLength(4);
    },
    60_000,
  );

  it("is about that of its bytes for a body that arrives byte by byte", async () => {
    const before = usedMemory();
    let held = 0;
    const byteByByte = function* () {
      for (let i = 0; i < MIB; i++) yield Buffer.from([i % 251]);
      held = usedMemory() - before;
    };
    expect(await readRequestBody(byteByByte(), 2 * MIB)).toHaveLength(MIB);
    expect(held).toBeLessThan(3 * MIB);
  }, 60_000);
});
