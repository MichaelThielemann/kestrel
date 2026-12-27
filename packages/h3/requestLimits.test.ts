import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { createApp, toNodeListener, toWebHandler } from "h3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  boot,
  defineModule,
  definePipeline,
  ok,
  silentLogger,
  type Context,
  type Kestrel,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { DEFAULT_JSON_BODY_READ_TIMEOUT_MS, createKestrelHandler } from "./index.ts";

const LIMIT = 256 * 1024;
const CHUNK = 16 * 1024;
const SLACK = 256 * 1024;

interface Served {
  base: string;
  bytesRead: () => number;
  runs: () => number;
  close: () => Promise<void>;
}

function watch(server: Server): () => number {
  let bytes = 0;
  server.prependListener("request", (req) => {
    const socket = req.socket;
    const record = () => {
      bytes = Math.max(bytes, socket.bytesRead);
    };
    req.once("close", record);
    socket.once("close", record);
  });
  return () => bytes;
}

const PARTS = { maxParts: 5, maxFiles: 3, maxFields: 4 };

async function bootProbe(
  http: { port: number; maxBodyBytes: number; maxJsonBodyBytes?: number } | null,
): Promise<{ kestrel: Kestrel; runs: () => number }> {
  let runs = 0;
  const probe = defineModule({
    name: "probe/count",
    provides: [],
    requires: [],
    configSchema: z.object({}),
    async setup() {
      return {};
    },
    steps: () => ({
      count: async (ctx: Context) => {
        runs += 1;
        return ok({ ...ctx, result: { ok: true } });
      },
      files: async (ctx: Context) => {
        runs += 1;
        return ok({ ...ctx, result: { files: ctx.files.length, fields: Object.keys(ctx.body).length } });
      },
    }),
    describe: () => ({
      count: { summary: "Counts the runs.", reads: [], writes: ["result"], output: { type: "object" } },
      files: {
        summary: "Counts the runs and the uploaded files.",
        reads: ["files", "body"],
        writes: ["result"],
        output: { type: "object" },
      },
    }),
  });
  const kestrel = await boot({
    config: {
      modules: [{ use: "./probe", config: {} }],
      triggers: [
        { http: "POST /upload", pipeline: "upload" },
        { http: "POST /files", pipeline: "files" },
      ],
      http: http === null ? null : { ...http, multipart: PARTS },
    },
    modules: { "./probe": probe },
    pipelines: [
      definePipeline({ name: "upload", steps: ["probe.count"] }),
      definePipeline({ name: "files", steps: ["probe.files"] }),
    ],
    logger: silentLogger,
  });
  return { kestrel, runs: () => runs };
}

interface Limits {
  maxBodyBytes?: number;
  maxJsonBodyBytes?: number;
}

async function coreServer(limits: Limits = {}): Promise<Served> {
  const { kestrel, runs } = await bootProbe({ port: 0, maxBodyBytes: LIMIT, ...limits });
  const port = (await kestrel.start()).http?.port ?? 0;
  return {
    base: `http://127.0.0.1:${port}`,
    bytesRead: () => 0,
    runs,
    close: async () => {
      await kestrel.stop({ timeoutMs: 100 });
    },
  };
}

async function h3Adapter(
  limits: Limits & { bodyReadTimeoutMs?: number; jsonBodyReadTimeoutMs?: number } = {},
): Promise<Served> {
  const { kestrel, runs } = await bootProbe(null);
  const app = createApp();
  app.use(createKestrelHandler(kestrel, { maxBodyBytes: LIMIT, multipart: PARTS, ...limits }));
  const server = createServer(toNodeListener(app));
  const bytesRead = watch(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await kestrel.stop({ timeoutMs: 100 });
  };
  return {
    base: `http://127.0.0.1:${boundaryCast<AddressInfo>(server.address(), "host").port}`,
    bytesRead,
    runs,
    close,
  };
}

function form(files: number, fields: number): FormData {
  const data = new FormData();
  for (let i = 0; i < files; i++) data.append("file", new Blob([`f${i}`], { type: "text/plain" }), `f${i}.txt`);
  for (let i = 0; i < fields; i++) data.append(`field${i}`, `v${i}`);
  return data;
}

interface Upload {
  contentLength?: number;
  send: number;
}

function upload(base: string, { contentLength, send }: Upload): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (contentLength !== undefined) headers["content-length"] = String(contentLength);
    const req = request(`${base}/upload`, { method: "POST", headers });
    let answered = false;
    req.on("response", (res) => {
      answered = true;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("error", (err) => {
      if (!answered) reject(err);
    });
    let sent = 0;
    const chunk = Buffer.alloc(CHUNK, 0x20);
    const pump = () => {
      while (!answered && sent < send) {
        sent += CHUNK;
        if (!req.write(chunk)) {
          req.once("drain", pump);
          return;
        }
      }
      if (!answered && contentLength === undefined) req.end();
    };
    req.flushHeaders();
    pump();
  });
}

interface Answer {
  status: number;
  body: string;
}

function readAnswers(raw: Buffer, count: number): Answer[] | null {
  const answers: Answer[] = [];
  let at = 0;
  while (answers.length < count) {
    const end = raw.indexOf("\r\n\r\n", at);
    if (end < 0) return null;
    const head = raw.subarray(at, end).toString("latin1").toLowerCase().split("\r\n");
    const status = Number(head[0]?.split(" ")[1]);
    at = end + 4;
    let body: Buffer = Buffer.alloc(0);
    if (head.includes("transfer-encoding: chunked")) {
      for (;;) {
        const line = raw.indexOf("\r\n", at);
        if (line < 0) return null;
        const size = Number.parseInt(raw.subarray(at, line).toString("latin1"), 16);
        if (raw.length < line + 2 + size + 2) return null;
        body = Buffer.concat([body, raw.subarray(line + 2, line + 2 + size)]);
        at = line + 2 + size + 2;
        if (size === 0) break;
      }
    } else {
      const length = Number(head.find((field) => field.startsWith("content-length:"))?.split(":")[1] ?? "0");
      if (raw.length < at + length) return null;
      body = raw.subarray(at, at + length);
      at += length;
    }
    answers.push({ status, body: body.toString("utf8") });
  }
  return answers;
}

function oversizeThenValid(base: string, declared: number): Promise<{ answers: Answer[]; writtenAfterAnswer: number }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let raw: Buffer = Buffer.alloc(0);
    let written = 0;
    let writtenAtAnswer: number | null = null;
    socket.on("data", (data: Buffer) => {
      raw = Buffer.concat([raw, data]);
      writtenAtAnswer ??= written;
      const answers = readAnswers(raw, 2);
      if (answers !== null) {
        socket.end();
        resolve({ answers, writtenAfterAnswer: declared - (writtenAtAnswer ?? declared) });
      }
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error(`connection closed after ${written} body bytes`)));
    const chunk = Buffer.alloc(CHUNK, 0x20);
    const pump = () => {
      while (written < declared) {
        const size = Math.min(CHUNK, declared - written);
        written += size;
        if (!socket.write(size === CHUNK ? chunk : chunk.subarray(0, size))) {
          socket.once("drain", pump);
          return;
        }
      }
      socket.write(
        `POST /upload HTTP/1.1\r\nhost: ${hostname}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`,
      );
    };
    socket.once("connect", () => {
      socket.write(
        `POST /upload HTTP/1.1\r\nhost: ${hostname}\r\ncontent-type: application/json\r\ncontent-length: ${declared}\r\n\r\n`,
      );
      pump();
    });
  });
}

describe.each([
  ["core server", coreServer],
  ["h3 adapter", h3Adapter],
])("request body limit: %s", (_name, start) => {
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  it("answers 413 to a Content-Length over the limit without reading the body", async () => {
    served = await start();
    const answer = await upload(served.base, { contentLength: 64 * 1024 * 1024, send: 0 });
    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(served.runs()).toBe(0);
  });

  it("answers 413 to a chunked body over the limit without running the pipeline", async () => {
    served = await start();
    const answer = await upload(served.base, { send: 16 * 1024 * 1024 });
    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(served.runs()).toBe(0);
  });

  it("keeps the connection usable when the client writes the whole oversize body after the 413", async () => {
    served = await start();
    const declared = 64 * 1024 * 1024;
    const { answers, writtenAfterAnswer } = await oversizeThenValid(served.base, declared);
    expect(answers.map((answer) => answer.status)).toEqual([413, 200]);
    expect(JSON.parse(answers[0]?.body ?? "")).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(writtenAfterAnswer).toBeGreaterThan(declared / 2);
    expect(served.runs()).toBe(1);
  });

  it("accepts a body of exactly the limit", async () => {
    served = await start();
    const answer = await upload(served.base, { contentLength: LIMIT, send: LIMIT });
    expect(answer.status).toBe(200);
    expect(served.runs()).toBe(1);
  });
});

describe.each([
  ["core server", coreServer],
  ["h3 adapter", h3Adapter],
])("multipart limits: %s", (_name, start) => {
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  it("accepts files and fields up to the limits", async () => {
    served = await start();
    const answer = await fetch(`${served.base}/files`, { method: "POST", body: form(3, 2) });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ files: 3, fields: 2 });
  });

  it("answers 413 past maxFiles, maxFields or maxParts without running the pipeline", async () => {
    served = await start();
    for (const body of [form(4, 0), form(0, 5), form(3, 3)]) {
      const answer = await fetch(`${served.base}/files`, { method: "POST", body });
      expect(answer.status).toBe(413);
      expect(await answer.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    }
    expect(served.runs()).toBe(0);
  });

  it("stops at the first part past the limit instead of parsing the rest", async () => {
    served = await start();
    const boundary = "limit-boundary";
    const part = (i: number) => `--${boundary}\r\ncontent-disposition: form-data; name="field${i}"\r\n\r\nv${i}\r\n`;
    const body = [0, 1, 2, 3, 4].map(part).join("") + `--${boundary}\r\nnot a part header` + "x".repeat(1024);
    const answer = await fetch(`${served.base}/files`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(answer.status).toBe(413);
  });

  it("counts parts against the boundary it parses with, whatever other Content-Type parameters say", async () => {
    served = await start();
    const part = '--x\r\ncontent-disposition: form-data; name="f"\r\n\r\n\r\n';
    const body = `${part.repeat(2000)}--x--\r\n`;
    const answers: Array<[string, number]> = [];
    for (const contentType of [
      'multipart/form-data; a="; boundary=q"; boundary=x',
      'multipart/form-data; foo="a;boundary=zzz"; boundary=x',
      "multipart/form-data; boundary=x, boundary=zzz",
      "multipart/form-data; boundary=zzz; boundary=x",
    ]) {
      answers.push([
        contentType,
        (await fetch(`${served.base}/files`, { method: "POST", headers: { "content-type": contentType }, body }))
          .status,
      ]);
    }
    expect(answers).toEqual([
      ['multipart/form-data; a="; boundary=q"; boundary=x', 413],
      ['multipart/form-data; foo="a;boundary=zzz"; boundary=x', 413],
      ["multipart/form-data; boundary=x, boundary=zzz", 400],
      ["multipart/form-data; boundary=zzz; boundary=x", 400],
    ]);
    expect(served.runs()).toBe(0);
  });

  it("refuses a multipart body for a pipeline that reads no files, before reading it", async () => {
    served = await start();
    const answer = await fetch(`${served.base}/upload`, { method: "POST", body: form(1, 1) });
    expect(answer.status).toBe(415);
    expect(await answer.json()).toMatchObject({ code: "UNSUPPORTED" });
    expect(served.runs()).toBe(0);
    const json = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(200);
  });
});

const JSON_LIMIT = 4 * 1024;

describe.each([
  ["core server", coreServer],
  ["h3 adapter", h3Adapter],
])("JSON body limit: %s", (_name, start) => {
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  const json = (size: number) => JSON.stringify({ text: "x".repeat(size) });

  it("answers 413 to a JSON body over maxJsonBodyBytes, on a route without files and on one whose pipeline reads files, without running the pipeline", async () => {
    served = await start({ maxJsonBodyBytes: JSON_LIMIT });
    for (const path of ["/upload", "/files"]) {
      const answer = await fetch(`${served.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json(JSON_LIMIT),
      });
      expect(answer.status, path).toBe(413);
      expect(await answer.json()).toMatchObject({
        code: "PAYLOAD_TOO_LARGE",
        error: `body exceeds ${JSON_LIMIT} bytes`,
      });
    }
    expect((await upload(served.base, { send: 64 * 1024 })).status).toBe(413);
    expect(served.runs()).toBe(0);
    const small = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json(16),
    });
    expect(small.status).toBe(200);
  });

  it("keeps maxBodyBytes for a multipart upload to a route whose pipeline reads files", async () => {
    served = await start({ maxJsonBodyBytes: JSON_LIMIT });
    const data = new FormData();
    data.append("file", new Blob(["x".repeat(LIMIT / 2)], { type: "text/plain" }), "big.txt");
    const answer = await fetch(`${served.base}/files`, { method: "POST", body: data });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ files: 1, fields: 0 });
  });

  it("applies maxBodyBytes to JSON when maxJsonBodyBytes is not set", async () => {
    served = await start();
    const answer = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json(LIMIT / 2),
    });
    expect(answer.status).toBe(200);
    expect(served.runs()).toBe(1);
  });
});

const SLOW_JSON = { path: "/upload", contentType: "application/json", body: "{}" + " ".repeat(14) };
const SLOW_MULTIPART = {
  path: "/files",
  contentType: "multipart/form-data; boundary=x",
  body: '--x\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\nhi\r\n--x--\r\n',
};

function slowUpload(base: string, pauseMs: number, { path, contentType, body } = SLOW_JSON): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": contentType, "content-length": String(body.length) },
    });
    req.write(body.slice(0, 8));
    const timer = setTimeout(() => req.end(body.slice(8)), pauseMs);
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      res.on("end", () => {
        req.destroy();
        resolve(res.statusCode ?? 0);
      });
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const MIB = 1024 * 1024;

describe.each([
  ["core server", coreServer],
  ["h3 adapter", h3Adapter],
])("default JSON body limit: %s", (_name, start) => {
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  it("answers 413 to a JSON body over 1 MiB before the pipeline runs, and accepts one of exactly 1 MiB", async () => {
    served = await start({ maxBodyBytes: 4 * MIB });
    const over = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(MIB) }),
    });
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE", error: `body exceeds ${MIB} bytes` });
    expect(served.runs()).toBe(0);
    const prefix = '{"text":"';
    const exact = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `${prefix}${"x".repeat(MIB - prefix.length - 2)}"}`,
    });
    expect(exact.status).toBe(200);
    expect(served.runs()).toBe(1);
  });

  it("accepts a multipart upload over 1 MiB and under maxBodyBytes", async () => {
    served = await start({ maxBodyBytes: 4 * MIB });
    const data = new FormData();
    data.append("file", new Blob(["x".repeat(2 * MIB)], { type: "text/plain" }), "big.txt");
    const answer = await fetch(`${served.base}/files`, { method: "POST", body: data });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ files: 1, fields: 0 });
  });

  it("lets maxJsonBodyBytes raise the limit up to maxBodyBytes", async () => {
    served = await start({ maxBodyBytes: 4 * MIB, maxJsonBodyBytes: 3 * MIB });
    const answer = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(2 * MIB) }),
    });
    expect(answer.status).toBe(200);
  });

  it("applies maxBodyBytes to JSON when it is below 1 MiB", async () => {
    served = await start({ maxBodyBytes: 64 * 1024 });
    const answer = await fetch(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(100 * 1024) }),
    });
    expect(answer.status).toBe(413);
  });
});

describe("h3 adapter limit options", () => {
  it("refuses a maxJsonBodyBytes or bodyReadTimeoutMs that is not a positive integer", async () => {
    const { kestrel } = await bootProbe(null);
    try {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => createKestrelHandler(kestrel, { maxJsonBodyBytes: value }), String(value)).toThrow(
          /maxJsonBodyBytes must be a positive integer/,
        );
        expect(() => createKestrelHandler(kestrel, { bodyReadTimeoutMs: value }), String(value)).toThrow(
          /bodyReadTimeoutMs must be a positive integer/,
        );
        expect(() => createKestrelHandler(kestrel, { jsonBodyReadTimeoutMs: value }), String(value)).toThrow(
          /jsonBodyReadTimeoutMs must be a positive integer/,
        );
      }
      expect(() =>
        createKestrelHandler(kestrel, { maxJsonBodyBytes: 1, jsonBodyReadTimeoutMs: 1, bodyReadTimeoutMs: 1 }),
      ).not.toThrow();
    } finally {
      await kestrel.stop({ timeoutMs: 100 });
    }
  });

  it("refuses a maxBufferedBodyBytes that is not a positive integer", async () => {
    const { kestrel } = await bootProbe(null);
    try {
      for (const value of [0, -1, 100_000_000.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => createKestrelHandler(kestrel, { maxBufferedBodyBytes: value }), String(value)).toThrow(
          /maxBufferedBodyBytes must be a positive integer/,
        );
      }
    } finally {
      await kestrel.stop({ timeoutMs: 100 });
    }
  });
});

describe("h3 adapter body read timeout", () => {
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  it("answers 408 to a body that has not arrived within bodyReadTimeoutMs, without running the pipeline", async () => {
    served = await h3Adapter({ bodyReadTimeoutMs: 100 });
    const started = performance.now();
    expect(await slowUpload(served.base, 2000)).toBe(408);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(served.runs()).toBe(0);
    expect(await slowUpload(served.base, 10)).toBe(200);
  });

  it("waits for a slow JSON body within the default of 30 s", async () => {
    expect(DEFAULT_JSON_BODY_READ_TIMEOUT_MS).toBe(30_000);
    served = await h3Adapter();
    expect(await slowUpload(served.base, 300)).toBe(200);
    expect(served.runs()).toBe(1);
  });

  it("answers 408 to a slow JSON body just past 30 s and not before when no option is set", async () => {
    served = await h3Adapter();
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const req = request(`${served.base}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "16" },
    });
    let status = 0;
    req.on("response", (res) => {
      status = res.statusCode ?? 0;
      res.resume();
    });
    req.on("error", () => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      req.write("{}");
      await flush();
      await flush();
      await vi.advanceTimersByTimeAsync(DEFAULT_JSON_BODY_READ_TIMEOUT_MS - 1);
      await flush();
      expect(status).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      await flush();
      await flush();
      expect(status).toBe(408);
      expect(served.runs()).toBe(0);
    } finally {
      vi.useRealTimers();
      req.destroy();
    }
  });

  it("answers 408 to a JSON body slower than jsonBodyReadTimeoutMs while a multipart body of the same pace passes", async () => {
    served = await h3Adapter({ jsonBodyReadTimeoutMs: 100 });
    expect(await slowUpload(served.base, 2000)).toBe(408);
    expect(served.runs()).toBe(0);
    expect(await slowUpload(served.base, 300, SLOW_MULTIPART)).toBe(200);
    expect(await slowUpload(served.base, 10)).toBe(200);
  });

  it("never lets jsonBodyReadTimeoutMs exceed bodyReadTimeoutMs, which also bounds multipart", async () => {
    served = await h3Adapter({ jsonBodyReadTimeoutMs: 5000, bodyReadTimeoutMs: 100 });
    expect(await slowUpload(served.base, 2000)).toBe(408);
    expect(await slowUpload(served.base, 2000, SLOW_MULTIPART)).toBe(408);
  });
});

describe("h3 adapter body reading", () => {
  it("stops reading a chunked body within one chunk past the limit", async () => {
    const served = await h3Adapter();
    try {
      expect((await upload(served.base, { send: 16 * 1024 * 1024 })).status).toBe(413);
    } finally {
      await served.close();
    }
    expect(served.bytesRead()).toBeGreaterThan(0);
    expect(served.bytesRead()).toBeLessThanOrEqual(LIMIT + CHUNK + SLACK);
  });
});

describe("h3 adapter with a body the host already holds", () => {
  it("applies the same limit to a web request body", async () => {
    const { kestrel, runs } = await bootProbe(null);
    try {
      const app = createApp();
      app.use(createKestrelHandler(kestrel, { maxBodyBytes: LIMIT }));
      const handle = toWebHandler(app);
      const post = (size: number) =>
        handle(
          new Request("http://localhost/upload", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: " ".repeat(size),
          }),
        );
      expect((await post(LIMIT)).status).toBe(200);
      const over = await post(LIMIT + 1);
      expect(over.status).toBe(413);
      expect(await over.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(runs()).toBe(1);
    } finally {
      await kestrel.stop({ timeoutMs: 100 });
    }
  });
});
