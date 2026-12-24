import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { createApp, toNodeListener, toWebHandler } from "h3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, defineModule, definePipeline, ok, type BodyBudget, type Context, type Kestrel, type Logger } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createKestrelHandler } from "./index.ts";

const budgets = vi.hoisted((): BodyBudget[] => []);

vi.mock("../core/src/triggers/bodyBudget.ts", async (importOriginal) => {
  const original = await importOriginal<{ createBodyBudget: (options: unknown) => BodyBudget }>();
  return {
    ...original,
    createBodyBudget: (options: unknown) => {
      const budget = original.createBodyBudget(options);
      budgets.push(budget);
      return budget;
    },
  };
});

vi.mock("node:http", async (importOriginal) => {
  const original = await importOriginal<{ createServer: (...args: unknown[]) => Server }>();
  return { ...original, createServer: (...args: unknown[]) => Object.assign(original.createServer(...args), { connectionsCheckingInterval: 25 }) };
});

const MAX_BODY = 64 * 1024;
const MAX_JSON = 4 * 1024;
const RESERVE = 8 * MAX_JSON;
const DEFAULT_LIMIT = 8 * MAX_BODY + RESERVE;
const SMALLEST_LIMIT = MAX_BODY + RESERVE;

interface Line {
  level: "info" | "error";
  message: string;
  [field: string]: unknown;
}

interface Options {
  maxBodyBytes?: number;
  maxBufferedBodyBytes?: number;
  deadlineMs?: number;
  deadlineOf?: "handler" | "host";
}

interface Served {
  port: number;
  held: () => number;
  runsWaiting: () => number;
  open: () => void;
  httpLines: () => Line[];
  stop: () => Promise<void>;
}

async function bootGate(http: Record<string, unknown> | null, logger: Logger): Promise<{ kestrel: Kestrel; waiting: () => number; open: () => void }> {
  let gate: Array<() => void> = [];
  const wait = () => new Promise<void>((resolve) => gate.push(resolve));
  const gateModule = defineModule({
    name: "gate/steps",
    provides: [],
    requires: [],
    configSchema: z.object({}),
    async setup() { return {}; },
    steps: () => ({
      pass: async (ctx: Context) => ok({ ...ctx, result: { files: ctx.files.length } }),
      wait: async (ctx: Context) => { await wait(); return ok({ ...ctx, result: { files: ctx.files.length } }); },
      refuse: async (ctx: Context) => ctx.fail("CONFLICT", "taken"),
      crash: async (): Promise<never> => { throw new Error("broken step"); },
    }),
    describe: () => ({
      pass: { summary: "Answers.", reads: ["files"], writes: ["result"], output: { type: "object" } },
      wait: { summary: "Answers once the gate opens.", reads: ["files"], writes: ["result"], output: { type: "object" } },
      refuse: { summary: "Refuses.", reads: ["files"], writes: [] },
      crash: { summary: "Throws.", reads: ["files"], writes: [] },
    }),
  });
  const names = ["pass", "wait", "refuse", "crash"];
  const kestrel = await boot({
    config: { modules: [{ use: "./gate", config: {} }], triggers: names.map((name) => ({ http: `POST /${name}`, pipeline: name })), http },
    modules: { "./gate": gateModule },
    pipelines: names.map((name) => definePipeline({ name, steps: [`gate.${name}`] })),
    logger,
  });
  return { kestrel, waiting: () => gate.length, open: () => { for (const pass of gate.splice(0)) pass(); gate = []; } };
}

function collectingLogger(): { logger: Logger; httpLines: () => Line[] } {
  const lines: Line[] = [];
  const push = (level: Line["level"]) => (message: string, data: Record<string, unknown> = {}) => { lines.push({ level, message, ...data }); };
  return { httpLines: () => lines.filter((line) => line.message === "http"), logger: { step() {}, info: push("info"), warn: push("info"), error: push("error") } };
}

function newestBudget(): BodyBudget {
  const budget = budgets.at(-1);
  if (budget === undefined) throw new Error("no body budget was created");
  return budget;
}

async function coreServer({ maxBodyBytes = MAX_BODY, maxBufferedBodyBytes, deadlineMs }: Options = {}): Promise<Served> {
  const { logger, httpLines } = collectingLogger();
  const { kestrel, waiting, open } = await bootGate({
    port: 0,
    maxBodyBytes,
    maxJsonBodyBytes: MAX_JSON,
    ...(maxBufferedBodyBytes === undefined ? {} : { maxBufferedBodyBytes }),
    ...(deadlineMs === undefined ? {} : { timeouts: { requestMs: deadlineMs, headersMs: deadlineMs } }),
  }, logger);
  const port = (await kestrel.start()).http?.port ?? 0;
  const budget = newestBudget();
  return { port, held: () => budget.bufferedBytes, runsWaiting: waiting, open, httpLines, stop: async () => { await kestrel.stop({ timeoutMs: 50 }); } };
}

function closed(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}

async function h3Adapter({ maxBodyBytes = MAX_BODY, maxBufferedBodyBytes, deadlineMs, deadlineOf = "handler" }: Options = {}): Promise<Served> {
  const { logger, httpLines } = collectingLogger();
  const { kestrel, waiting, open } = await bootGate(null, logger);
  const app = createApp({ onError: (_error, event) => { event.node.res.end(); } });
  app.use(createKestrelHandler(kestrel, {
    maxBodyBytes,
    maxJsonBodyBytes: MAX_JSON,
    logger,
    ...(maxBufferedBodyBytes === undefined ? {} : { maxBufferedBodyBytes }),
    ...(deadlineMs === undefined || deadlineOf === "host" ? {} : { bodyReadTimeoutMs: deadlineMs, jsonBodyReadTimeoutMs: deadlineMs }),
  }));
  const budget = newestBudget();
  const server = createServer(deadlineMs === undefined || deadlineOf === "handler" ? {} : { requestTimeout: deadlineMs, headersTimeout: deadlineMs }, toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = async () => {
    await closed(server);
    await kestrel.stop({ timeoutMs: 50 });
  };
  return { port: boundaryCast<AddressInfo>(server.address(), "host").port, held: () => budget.bufferedBytes, runsWaiting: waiting, open, httpLines, stop };
}

const hostDeadline = (options: Options = {}): Promise<Served> => h3Adapter({ ...options, deadlineOf: "host" });

interface Kind {
  contentType: string;
  bodyOfBytes: (size: number) => string;
  max: number;
}

const FILE_HEAD = '--x\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\n';
const FILE_TAIL = "\r\n--x--\r\n";
const file: Kind = { contentType: "multipart/form-data; boundary=x", max: MAX_BODY, bodyOfBytes: (size) => `${FILE_HEAD}${"a".repeat(size - FILE_HEAD.length - FILE_TAIL.length)}${FILE_TAIL}` };
const json: Kind = { contentType: "application/json", max: MAX_JSON, bodyOfBytes: (size) => `{"text":"${"a".repeat(size - 11)}"}` };

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: { error?: string; code?: string; retryable?: boolean; details?: Record<string, unknown> };
}

interface Exchange {
  socket: Socket;
  answer: Promise<Answer>;
}

function parsedAnswer(raw: string): Answer | undefined {
  const end = raw.indexOf("\r\n\r\n");
  if (end === -1) return undefined;
  const [first = "", ...fields] = raw.slice(0, end).split("\r\n");
  const headers = Object.fromEntries(fields.map((field) => [field.slice(0, field.indexOf(":")).toLowerCase(), field.slice(field.indexOf(":") + 1).trim()]));
  const status = Number(first.split(" ")[1]);
  const text = raw.slice(end + 4);
  if (headers["transfer-encoding"] === "chunked") {
    if (!text.endsWith("0\r\n\r\n")) return undefined;
    return { status, headers, body: boundaryCast<Answer["body"]>(JSON.parse(text.slice(text.indexOf("\r\n") + 2, text.lastIndexOf("\r\n0\r\n"))), "json") };
  }
  if (headers["content-length"] === undefined) return { status, headers, body: {} };
  if (text.length < Number(headers["content-length"])) return undefined;
  return { status, headers, body: text === "" ? {} : boundaryCast<Answer["body"]>(JSON.parse(text), "json") };
}

function exchange(port: number, path: string, headers: Record<string, string | number>, sent = ""): Exchange {
  const socket = connect(port, "127.0.0.1");
  const answer = new Promise<Answer>((resolve, reject) => {
    let raw = "";
    const collect = (data: Buffer) => {
      raw += data.toString("latin1");
      const done = parsedAnswer(raw);
      if (done === undefined) return;
      socket.off("data", collect);
      resolve(done);
    };
    socket.on("data", collect);
    socket.on("error", () => undefined);
    socket.on("close", () => reject(new Error(`connection closed after ${JSON.stringify(raw.slice(0, 80))}`)));
  });
  answer.catch(() => undefined);
  const lines = Object.entries({ host: "notes.test", ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
  socket.write(`POST ${path} HTTP/1.1\r\n${lines.join("")}\r\n${sent}`);
  opened.push(socket);
  return { socket, answer };
}

function send(port: number, path: string, kind: Kind, body: string, extra: Record<string, string> = {}): Exchange {
  return exchange(port, path, { "content-type": kind.contentType, "content-length": body.length, ...extra }, body);
}

function nextStatus(socket: Socket): Promise<string> {
  const status = new Promise<string>((resolve) => socket.once("data", (data: Buffer) => resolve(data.toString("latin1").slice(0, 12))));
  socket.write("POST /pass HTTP/1.1\r\nhost: notes.test\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}");
  return status;
}

function chunk(text: string): string {
  return `${text.length.toString(16)}\r\n${text}\r\n`;
}

let opened: Socket[] = [];
let served: Served | undefined;

afterEach(async () => {
  for (const socket of opened.splice(0)) socket.destroy();
  opened = [];
  served?.open();
  await served?.stop();
  served = undefined;
  budgets.length = 0;
});

const holds = (server: Served, bytes: number) => vi.waitFor(() => expect(server.held()).toBe(bytes), { timeout: 5000 });

const servers: Array<[string, (options?: Options) => Promise<Served>]> = [["core server", coreServer], ["h3 adapter", h3Adapter]];
const kinds: Array<[string, Kind]> = [["file", file], ["JSON", json]];
const both = servers.flatMap(([server, start]) => kinds.map(([name, kind]): [string, string, (options?: Options) => Promise<Served>, Kind] => [server, name, start, kind]));

describe.each(both)("bytes of a request body, %s, %s body", (_server, _kind, start, kind) => {
  const size = kind.max;

  it("are held until the run has ended, and not longer", async () => {
    served = await start();
    const { answer } = send(served.port, "/wait", kind, kind.bodyOfBytes(size));
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(1));
    expect(served.held()).toBe(size);
    served.open();
    expect((await answer).status).toBe(200);
    expect(served.held()).toBe(0);
  });

  it("are released when a step refuses or throws", async () => {
    served = await start();
    expect((await send(served.port, "/refuse", kind, kind.bodyOfBytes(size)).answer).status).toBe(409);
    expect(served.held()).toBe(0);
    expect((await send(served.port, "/crash", kind, kind.bodyOfBytes(size)).answer).status).toBe(500);
    expect(served.held()).toBe(0);
  });

  it("are released when the client goes in the middle of the body", async () => {
    served = await start();
    const { socket } = exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": size }, kind.bodyOfBytes(size).slice(0, 1000));
    await holds(served, 1000);
    socket.destroy();
    await holds(served, 0);
    expect(served.httpLines()).toEqual([expect.objectContaining({ status: 400, reason: "body not received: connection closed" })]);
  });

  it("stay held when the client goes during the run, and are released when the run ends", async () => {
    served = await start();
    const { socket } = send(served.port, "/wait", kind, kind.bodyOfBytes(size));
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(1));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(served.held()).toBe(size);
    served.open();
    await holds(served, 0);
  });

  it("are released at the read deadline of a body that stalls", async () => {
    served = await start({ deadlineMs: 800 });
    const { answer } = exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": size }, kind.bodyOfBytes(size).slice(0, 1000));
    await holds(served, 1000);
    expect((await answer).status).toBe(408);
    await holds(served, 0);
  });

  it("are released when the HTTP parser refuses the framing of the body", async () => {
    served = await start();
    const { socket, answer } = exchange(served.port, "/pass", { "content-type": kind.contentType, "transfer-encoding": "chunked" }, chunk(kind.bodyOfBytes(1000)));
    await holds(served, 1000);
    socket.write("no chunk size\r\n");
    expect((await answer).status).toBe(400);
    await holds(served, 0);
    expect(served.httpLines()).toEqual([expect.objectContaining({ status: 400, reason: "invalid body: malformed HTTP framing" })]);
  });

  it("are released when the body arrived and does not parse", async () => {
    served = await start();
    expect((await send(served.port, "/pass", kind, kind.bodyOfBytes(1000).slice(0, -5)).answer).status).toBe(400);
    expect(served.held()).toBe(0);
  });

  it("are released when a body without a declared length passes the limit for one body", async () => {
    served = await start();
    const { socket, answer } = exchange(served.port, "/pass", { "content-type": kind.contentType, "transfer-encoding": "chunked" }, chunk("a".repeat(1000)));
    await holds(served, 1000);
    socket.write(chunk("a".repeat(size)));
    expect((await answer).status).toBe(413);
    expect(served.held()).toBe(0);
  });

  it("are released when the server stops in the middle of the body", async () => {
    served = await start();
    exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": size }, kind.bodyOfBytes(size).slice(0, 1000));
    await holds(served, 1000);
    await served.stop();
    await holds(served, 0);
  });

  it("are released when a run that outlives the stop of the server ends", async () => {
    served = await start();
    send(served.port, "/wait", kind, kind.bodyOfBytes(size));
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(1));
    await served.stop();
    expect(served.held()).toBe(size);
    served.open();
    await holds(served, 0);
  });

  it("are not counted before they arrive, whatever length the requests declare", async () => {
    served = await start({ maxBufferedBodyBytes: SMALLEST_LIMIT });
    for (let i = 0; i < 20; i++) exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": size });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(served.held()).toBe(0);
    expect((await send(served.port, "/pass", kind, kind.bodyOfBytes(size)).answer).status).toBe(200);
    expect(served.held()).toBe(0);
  });
});

describe.each(kinds)("bytes of a request body, h3 adapter without a read timeout, %s body", (_name, kind) => {
  it("are released when the host's request timeout ends the upload", async () => {
    served = await hostDeadline({ deadlineMs: 800 });
    const { answer } = exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": 2000 }, kind.bodyOfBytes(2000).slice(0, 1000));
    await holds(served, 1000);
    expect((await answer).status).toBe(408);
    await holds(served, 0);
  });
});

describe("bytes of a request body the host already holds", () => {
  it("count against the limit until the run has ended", async () => {
    const { kestrel, waiting, open } = await bootGate(null, collectingLogger().logger);
    try {
      const app = createApp();
      app.use(createKestrelHandler(kestrel, { maxBodyBytes: MAX_BODY, maxJsonBodyBytes: MAX_JSON, maxBufferedBodyBytes: SMALLEST_LIMIT }));
      const handle = toWebHandler(app);
      const budget = newestBudget();
      const post = (path: string) => handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": file.contentType }, body: file.bodyOfBytes(MAX_BODY) }));
      const first = post("/wait");
      await vi.waitFor(() => expect(waiting()).toBe(1));
      expect(budget.bufferedBytes).toBe(MAX_BODY);
      expect((await post("/pass")).status).toBe(503);
      open();
      expect((await first).status).toBe(200);
      expect(budget.bufferedBytes).toBe(0);
    } finally {
      await kestrel.stop({ timeoutMs: 100 });
    }
  });
});

describe.each(servers)("the limit for the bodies of all requests, %s", (name, start) => {
  const setting = name === "core server" ? "http.maxBufferedBodyBytes" : "maxBufferedBodyBytes";

  async function fillUploads(server: Served, count: number): Promise<Exchange[]> {
    const uploads = Array.from({ length: count }, () => send(server.port, "/wait", file, file.bodyOfBytes(MAX_BODY)));
    await vi.waitFor(() => expect(server.runsWaiting()).toBe(count), { timeout: 5000 });
    return uploads;
  }

  it("runs eight uploads of the largest size at once and answers the ninth 503 with the reason and a wait", async () => {
    served = await start();
    const running = await fillUploads(served, 8);
    expect(served.held()).toBe(8 * MAX_BODY);
    const ninth = await send(served.port, "/wait", file, file.bodyOfBytes(MAX_BODY)).answer;
    expect(ninth.status).toBe(503);
    expect(ninth.headers["retry-after"]).toBe("5");
    expect(ninth.body).toMatchObject({ code: "TRANSIENT", retryable: true, details: { reason: "body-budget", retryAfterSeconds: 5 } });
    expect(ninth.body.error).toBe("request body not accepted: the bodies of other requests use up the memory set aside for them");
    expect(served.httpLines()).toEqual([
      expect.objectContaining({ level: "error", pipeline: "wait", status: 503, reason: "body-budget", declaredBytes: MAX_BODY, bufferedBytes: 8 * MAX_BODY, bufferLimitBytes: DEFAULT_LIMIT - RESERVE, hint: `raise ${setting} if the server has the memory for it` }),
    ]);
    expect(served.httpLines()[0]?.runId).toBe(ninth.headers["x-kestrel-run-id"]);
    served.open();
    expect((await Promise.all(running.map((upload) => upload.answer))).map((answer) => answer.status)).toEqual(Array.from({ length: 8 }, () => 200));
    expect(served.held()).toBe(0);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY)).answer).status).toBe(200);
  });

  it("refuses only the upload that no longer fits when nine arrive piece by piece at the same time", async () => {
    served = await start();
    const body = file.bodyOfBytes(MAX_BODY);
    const uploads = Array.from({ length: 9 }, () => exchange(served?.port ?? 0, "/wait", { "content-type": file.contentType, "content-length": MAX_BODY }));
    const statuses: number[] = [];
    for (const { answer } of uploads) void answer.then(({ status }) => statuses.push(status));
    const step = MAX_BODY / 16;
    for (let at = 0; at < MAX_BODY; at += step) {
      for (const { socket } of uploads) socket.write(body.slice(at, at + step));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(8), { timeout: 5000 });
    await vi.waitFor(() => expect(statuses).toEqual([503]));
    expect(served.held()).toBe(8 * MAX_BODY);
    served.open();
    await vi.waitFor(() => expect(statuses.filter((status) => status === 200)).toHaveLength(8));
    expect(served.held()).toBe(0);
  });

  it("answers a client that writes the whole body before it reads, and keeps the connection usable", async () => {
    served = await start({ maxBufferedBodyBytes: SMALLEST_LIMIT });
    await fillUploads(served, 1);
    const late = send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY));
    expect((await late.answer).status).toBe(503);
    expect(await nextStatus(late.socket)).toBe("HTTP/1.1 200");
  });

  it("answers a client whose body runs out of room on the way once it has written all of it, and keeps the connection usable", async () => {
    const large = 8 * 1024 * 1024;
    served = await start({ maxBodyBytes: large, maxBufferedBodyBytes: large + RESERVE });
    const body = file.bodyOfBytes(large);
    const cut = exchange(served.port, "/pass", { "content-type": file.contentType, "content-length": large }, body.slice(0, 1000));
    await holds(served, 1000);
    send(served.port, "/wait", file, file.bodyOfBytes(large - 1000));
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(1), { timeout: 5000 });
    cut.socket.write(body.slice(1000));
    const answer = await cut.answer;
    expect([answer.status, answer.headers["retry-after"], answer.body.details]).toEqual([503, "5", { reason: "body-budget", retryAfterSeconds: 5 }]);
    expect(served.held()).toBe(large - 1000);
    expect(await nextStatus(cut.socket)).toBe("HTTP/1.1 200");
  });

  it("keeps room for bodies without a file while uploads use up their share", async () => {
    served = await start();
    await fillUploads(served, 8);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(1000)).answer).status).toBe(503);
    expect(served.httpLines()).toEqual([expect.objectContaining({ bufferedBytes: 8 * MAX_BODY, bufferLimitBytes: 8 * MAX_BODY })]);
    const saves = Array.from({ length: 8 }, () => send(served?.port ?? 0, "/wait", json, json.bodyOfBytes(MAX_JSON)));
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(16), { timeout: 5000 });
    expect(served.held()).toBe(DEFAULT_LIMIT);
    const over = await send(served.port, "/pass", json, "{}").answer;
    expect([over.status, over.body.details]).toEqual([503, { reason: "body-budget", retryAfterSeconds: 5 }]);
    expect(served.httpLines().slice(1)).toEqual([expect.objectContaining({ reason: "body-budget", bufferedBytes: DEFAULT_LIMIT, bufferLimitBytes: DEFAULT_LIMIT })]);
    expect((await exchange(served.port, "/pass", { "content-length": 0 }).answer).status).toBe(200);
    served.open();
    expect((await Promise.all(saves.map((save) => save.answer))).every((answer) => answer.status === 200)).toBe(true);
    expect(served.held()).toBe(0);
  });

  it("does not start with a limit below one upload of the largest size and the reserve, and names the smallest one", async () => {
    await expect(start({ maxBufferedBodyBytes: SMALLEST_LIMIT - 1 })).rejects.toThrow(`maxBufferedBodyBytes: must be at least ${SMALLEST_LIMIT} (maxBodyBytes plus 8 times maxJsonBodyBytes), got ${SMALLEST_LIMIT - 1}`);
    served = await start({ maxBufferedBodyBytes: SMALLEST_LIMIT });
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY)).answer).status).toBe(200);
  });
});
