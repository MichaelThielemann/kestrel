import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { createApp, toNodeListener, toWebHandler } from "h3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  boot,
  defineModule,
  definePipeline,
  ok,
  type BodyBudget,
  type Context,
  type Kestrel,
  type Logger,
} from "@michaelthielemann/kestrel";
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

const MAX_BODY = 64 * 1024;
const MAX_JSON = 4 * 1024;
const JSON_LIMIT = 4 * MAX_JSON;
const FILE_LIMIT = 8 * MAX_BODY;
const SMALLEST_LIMIT = MAX_BODY + JSON_LIMIT;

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

async function bootGate(
  http: Record<string, unknown> | null,
  logger: Logger,
): Promise<{ kestrel: Kestrel; waiting: () => number; open: () => void }> {
  let gate: Array<() => void> = [];
  const wait = () => new Promise<void>((resolve) => gate.push(resolve));
  const gateModule = defineModule({
    name: "gate/steps",
    provides: [],
    requires: [],
    configSchema: z.object({}),
    async setup() {
      return {};
    },
    steps: () => ({
      pass: async (ctx: Context) => ok({ ...ctx, result: { files: ctx.files.length } }),
      wait: async (ctx: Context) => {
        await wait();
        return ok({ ...ctx, result: { files: ctx.files.length } });
      },
      refuse: async (ctx: Context) => ctx.fail("CONFLICT", "taken"),
      crash: async (): Promise<never> => {
        throw new Error("broken step");
      },
      note: async (ctx: Context) => ok({ ...ctx, result: { text: ctx.payload.text ?? null } }),
    }),
    describe: () => ({
      pass: { summary: "Answers.", reads: ["files"], writes: ["result"], output: { type: "object" } },
      wait: {
        summary: "Answers once the gate opens.",
        reads: ["files"],
        writes: ["result"],
        output: { type: "object" },
      },
      refuse: { summary: "Refuses.", reads: ["files"], writes: [] },
      crash: { summary: "Throws.", reads: ["files"], writes: [] },
      note: {
        summary: "Answers without reading files.",
        reads: ["payload"],
        writes: ["result"],
        output: { type: "object" },
      },
    }),
  });
  const names = ["pass", "wait", "refuse", "crash", "note"];
  const kestrel = await boot({
    config: {
      modules: [{ use: "./gate", config: {} }],
      triggers: names.map((name) => ({ http: `POST /${name}`, pipeline: name })),
      http,
    },
    modules: { "./gate": gateModule },
    pipelines: names.map((name) => definePipeline({ name, steps: [`gate.${name}`] })),
    logger,
  });
  return {
    kestrel,
    waiting: () => gate.length,
    open: () => {
      for (const pass of gate.splice(0)) pass();
      gate = [];
    },
  };
}

function collectingLogger(): { logger: Logger; httpLines: () => Line[] } {
  const lines: Line[] = [];
  const push =
    (level: Line["level"]) =>
    (message: string, data: Record<string, unknown> = {}) => {
      lines.push({ level, message, ...data });
    };
  return {
    httpLines: () => lines.filter((line) => line.message === "http"),
    logger: { step() {}, info: push("info"), warn: push("info"), error: push("error") },
  };
}

function newestBudget(): BodyBudget {
  const budget = budgets.at(-1);
  if (budget === undefined) throw new Error("no body budget was created");
  return budget;
}

async function coreServer({
  maxBodyBytes = MAX_BODY,
  maxBufferedBodyBytes,
  deadlineMs,
}: Options = {}): Promise<Served> {
  const { logger, httpLines } = collectingLogger();
  const { kestrel, waiting, open } = await bootGate(
    {
      port: 0,
      maxBodyBytes,
      maxJsonBodyBytes: MAX_JSON,
      ...(maxBufferedBodyBytes === undefined ? {} : { maxBufferedBodyBytes }),
      ...(deadlineMs === undefined ? {} : { timeouts: { requestMs: deadlineMs, headersMs: deadlineMs } }),
    },
    logger,
  );
  const port = (await kestrel.start()).http?.port ?? 0;
  const budget = newestBudget();
  return {
    port,
    held: () => budget.bufferedBytes,
    runsWaiting: waiting,
    open,
    httpLines,
    stop: async () => {
      await kestrel.stop({ timeoutMs: 50 });
    },
  };
}

function closed(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function h3Adapter({
  maxBodyBytes = MAX_BODY,
  maxBufferedBodyBytes,
  deadlineMs,
  deadlineOf = "handler",
}: Options = {}): Promise<Served> {
  const { logger, httpLines } = collectingLogger();
  const { kestrel, waiting, open } = await bootGate(null, logger);
  const app = createApp({
    onError: (_error, event) => {
      event.node.res.end();
    },
  });
  app.use(
    createKestrelHandler(kestrel, {
      maxBodyBytes,
      maxJsonBodyBytes: MAX_JSON,
      logger,
      ...(maxBufferedBodyBytes === undefined ? {} : { maxBufferedBodyBytes }),
      ...(deadlineMs === undefined || deadlineOf === "host"
        ? {}
        : { bodyReadTimeoutMs: deadlineMs, jsonBodyReadTimeoutMs: deadlineMs }),
    }),
  );
  const budget = newestBudget();
  const server = createServer(
    deadlineMs === undefined || deadlineOf === "handler"
      ? {}
      : { requestTimeout: deadlineMs, headersTimeout: deadlineMs, connectionsCheckingInterval: 25 },
    toNodeListener(app),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = async () => {
    await closed(server);
    await kestrel.stop({ timeoutMs: 50 });
  };
  return {
    port: boundaryCast<AddressInfo>(server.address(), "host").port,
    held: () => budget.bufferedBytes,
    runsWaiting: waiting,
    open,
    httpLines,
    stop,
  };
}

const hostDeadline = (options: Options = {}): Promise<Served> => h3Adapter({ ...options, deadlineOf: "host" });

interface Kind {
  contentType: string;
  bodyOfBytes: (size: number) => string;
  max: number;
}

const FILE_HEAD =
  '--x\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\n';
const FILE_TAIL = "\r\n--x--\r\n";
const file: Kind = {
  contentType: "multipart/form-data; boundary=x",
  max: MAX_BODY,
  bodyOfBytes: (size) => `${FILE_HEAD}${"a".repeat(size - FILE_HEAD.length - FILE_TAIL.length)}${FILE_TAIL}`,
};
const json: Kind = {
  contentType: "application/json",
  max: MAX_JSON,
  bodyOfBytes: (size) => `{"text":"${"a".repeat(size - 11)}"}`,
};

function withField(...sizes: number[]): string {
  return `${sizes.map((size, i) => `--x\r\ncontent-disposition: form-data; name="field${i}"\r\n\r\n${"f".repeat(size)}\r\n`).join("")}${file.bodyOfBytes(1000)}`;
}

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
  const headers = Object.fromEntries(
    fields.map((field) => [
      field.slice(0, field.indexOf(":")).toLowerCase(),
      field.slice(field.indexOf(":") + 1).trim(),
    ]),
  );
  const status = Number(first.split(" ")[1]);
  const text = raw.slice(end + 4);
  if (headers["transfer-encoding"] === "chunked") {
    if (!text.endsWith("0\r\n\r\n")) return undefined;
    return {
      status,
      headers,
      body: boundaryCast<Answer["body"]>(
        JSON.parse(text.slice(text.indexOf("\r\n") + 2, text.lastIndexOf("\r\n0\r\n"))),
        "json",
      ),
    };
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
  const status = new Promise<string>((resolve) =>
    socket.once("data", (data: Buffer) => resolve(data.toString("latin1").slice(0, 12))),
  );
  socket.write(
    "POST /pass HTTP/1.1\r\nhost: notes.test\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}",
  );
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

const servers: Array<[string, (options?: Options) => Promise<Served>]> = [
  ["core server", coreServer],
  ["h3 adapter", h3Adapter],
];
const kinds: Array<[string, Kind]> = [
  ["file", file],
  ["JSON", json],
];
const both = servers.flatMap(([server, start]) =>
  kinds.map(([name, kind]): [string, string, (options?: Options) => Promise<Served>, Kind] => [
    server,
    name,
    start,
    kind,
  ]),
);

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
    const { socket } = exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "content-length": size },
      kind.bodyOfBytes(size).slice(0, 1000),
    );
    await holds(served, 1000);
    socket.destroy();
    await holds(served, 0);
    expect(served.httpLines()).toEqual([
      expect.objectContaining({ status: 400, reason: "body not received: connection closed" }),
    ]);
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
    const begin = performance.now();
    const { answer } = exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "content-length": size },
      kind.bodyOfBytes(size).slice(0, 1000),
    );
    await holds(served, 1000);
    expect((await answer).status).toBe(408);
    await holds(served, 0);
    expect(performance.now() - begin).toBeLessThan(4000);
  });

  it("are released when the HTTP parser refuses the framing of the body", async () => {
    served = await start();
    const { socket, answer } = exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "transfer-encoding": "chunked" },
      chunk(kind.bodyOfBytes(1000)),
    );
    await holds(served, 1000);
    socket.write("no chunk size\r\n");
    expect((await answer).status).toBe(400);
    await holds(served, 0);
    expect(served.httpLines()).toEqual([
      expect.objectContaining({ status: 400, reason: "invalid body: malformed HTTP framing" }),
    ]);
  });

  it("are released when the body arrived and does not parse", async () => {
    served = await start();
    expect((await send(served.port, "/pass", kind, kind.bodyOfBytes(1000).slice(0, -5)).answer).status).toBe(400);
    expect(served.held()).toBe(0);
  });

  it("are released when a body without a declared length passes the limit for one body", async () => {
    served = await start();
    const { socket, answer } = exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "transfer-encoding": "chunked" },
      chunk("a".repeat(1000)),
    );
    await holds(served, 1000);
    socket.write(chunk("a".repeat(size)));
    expect((await answer).status).toBe(413);
    expect(served.held()).toBe(0);
  });

  it("are released when the server stops in the middle of the body", async () => {
    served = await start();
    exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "content-length": size },
      kind.bodyOfBytes(size).slice(0, 1000),
    );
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
    for (let i = 0; i < 20; i++)
      exchange(served.port, "/pass", { "content-type": kind.contentType, "content-length": size });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(served.held()).toBe(0);
    expect((await send(served.port, "/pass", kind, kind.bodyOfBytes(size)).answer).status).toBe(200);
    expect(served.held()).toBe(0);
  });
});

describe.each(kinds)("bytes of a request body, h3 adapter without a read timeout, %s body", (_name, kind) => {
  it("are released when the host's request timeout ends the upload", async () => {
    served = await hostDeadline({ deadlineMs: 800 });
    const { answer } = exchange(
      served.port,
      "/pass",
      { "content-type": kind.contentType, "content-length": 2000 },
      kind.bodyOfBytes(2000).slice(0, 1000),
    );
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
      app.use(
        createKestrelHandler(kestrel, {
          maxBodyBytes: MAX_BODY,
          maxJsonBodyBytes: MAX_JSON,
          maxBufferedBodyBytes: SMALLEST_LIMIT,
        }),
      );
      const handle = toWebHandler(app);
      const budget = newestBudget();
      const post = (path: string) =>
        handle(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": file.contentType },
            body: file.bodyOfBytes(MAX_BODY),
          }),
        );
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

const BUDGET_DETAILS = {
  files: { reason: "body-budget", pot: "files", retryAfterSeconds: 5 },
  json: { reason: "body-budget", pot: "json", retryAfterSeconds: 5 },
};

describe.each(servers)("the limit for the bodies of all requests, %s", (name, start) => {
  const setting = name === "core server" ? "http.maxBufferedBodyBytes" : "maxBufferedBodyBytes";

  async function fill(
    server: Served,
    count: number,
    kind: Kind,
    body = kind.bodyOfBytes(kind.max),
  ): Promise<Exchange[]> {
    const before = server.runsWaiting();
    const requests = Array.from({ length: count }, () => send(server.port, "/wait", kind, body));
    await vi.waitFor(() => expect(server.runsWaiting()).toBe(before + count), { timeout: 5000 });
    return requests;
  }

  it("runs eight uploads of the largest size at once and answers the ninth 503 with the reason and a wait", async () => {
    served = await start();
    const running = await fill(served, 8, file);
    expect(served.held()).toBe(FILE_LIMIT);
    const ninth = await send(served.port, "/wait", file, file.bodyOfBytes(MAX_BODY)).answer;
    expect(ninth.status).toBe(503);
    expect(ninth.headers["retry-after"]).toBe("5");
    expect(ninth.body).toMatchObject({ code: "TRANSIENT", retryable: true, details: BUDGET_DETAILS.files });
    expect(ninth.body.error).toBe(
      "request body not accepted: the uploads of other requests use up the memory set aside for uploads",
    );
    expect(served.httpLines()).toEqual([
      expect.objectContaining({
        level: "error",
        pipeline: "wait",
        status: 503,
        reason: "body-budget",
        pot: "files",
        declaredBytes: MAX_BODY,
        bufferedBytes: FILE_LIMIT,
        bufferLimitBytes: FILE_LIMIT,
        hint: `raise ${setting} if the server has the memory for it`,
      }),
    ]);
    expect(served.httpLines()[0]?.runId).toBe(ninth.headers["x-kestrel-run-id"]);
    served.open();
    expect((await Promise.all(running.map((upload) => upload.answer))).map((answer) => answer.status)).toEqual(
      Array.from({ length: 8 }, () => 200),
    );
    expect(served.held()).toBe(0);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY)).answer).status).toBe(200);
  });

  it("refuses only the upload that no longer fits when nine arrive piece by piece at the same time", async () => {
    served = await start();
    const body = file.bodyOfBytes(MAX_BODY);
    const uploads = Array.from({ length: 9 }, () =>
      exchange(served?.port ?? 0, "/wait", { "content-type": file.contentType, "content-length": MAX_BODY }),
    );
    const statuses: number[] = [];
    for (const { answer } of uploads) void answer.then(({ status }) => statuses.push(status));
    const step = MAX_BODY / 16;
    for (let at = 0; at < MAX_BODY; at += step) {
      for (const { socket } of uploads) socket.write(body.slice(at, at + step));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await vi.waitFor(() => expect(served?.runsWaiting()).toBe(8), { timeout: 5000 });
    await vi.waitFor(() => expect(statuses).toEqual([503]));
    expect(served.held()).toBe(FILE_LIMIT);
    served.open();
    await vi.waitFor(() => expect(statuses.filter((status) => status === 200)).toHaveLength(8));
    expect(served.held()).toBe(0);
  });

  it("answers a client that writes the whole body before it reads, and keeps the connection usable", async () => {
    served = await start({ maxBufferedBodyBytes: SMALLEST_LIMIT });
    await fill(served, 1, file);
    const late = send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY));
    expect((await late.answer).status).toBe(503);
    expect(await nextStatus(late.socket)).toBe("HTTP/1.1 200");
  });

  async function cutUpload(options: Options): Promise<{ cut: Exchange; rest: string; running: number }> {
    const large = 8 * 1024 * 1024;
    served = await start({ ...options, maxBodyBytes: large, maxBufferedBodyBytes: large + JSON_LIMIT });
    const body = file.bodyOfBytes(large);
    const cut = exchange(
      served.port,
      "/pass",
      { "content-type": file.contentType, "content-length": large },
      body.slice(0, 1000),
    );
    await holds(served, 1000);
    await fill(served, 1, file, file.bodyOfBytes(large - 1000));
    return { cut, rest: body.slice(1000), running: large - 1000 };
  }

  it("answers a client whose body runs out of room on the way once it has written all of it, and keeps the connection usable", async () => {
    const { cut, rest, running } = await cutUpload({});
    cut.socket.write(rest);
    const answer = await cut.answer;
    expect([answer.status, answer.headers["retry-after"], answer.body.details]).toEqual([
      503,
      "5",
      BUDGET_DETAILS.files,
    ]);
    expect(served?.held()).toBe(running);
    expect(await nextStatus(cut.socket)).toBe("HTTP/1.1 200");
  });

  it("still names the missing room when the rest of a body that ran out of it stalls or never comes", async () => {
    const stalled = await cutUpload({ deadlineMs: 1500 });
    stalled.cut.socket.write(stalled.rest.slice(0, 1000));
    await holds(served ?? expect.fail(), stalled.running);
    const answer = await stalled.cut.answer;
    expect([answer.status, answer.headers["retry-after"], answer.body.details]).toEqual([
      503,
      "5",
      BUDGET_DETAILS.files,
    ]);
    const line = { status: 503, reason: "body-budget", pot: "files", bufferLimitBytes: 8 * 1024 * 1024 };
    expect(served?.httpLines()).toEqual([expect.objectContaining(line)]);
    served?.open();
    await served?.stop();
    const gone = await cutUpload({});
    gone.cut.socket.write(gone.rest.slice(0, 1000));
    await holds(served ?? expect.fail(), gone.running);
    gone.cut.socket.destroy();
    await vi.waitFor(() => expect(served?.httpLines()).toEqual([expect.objectContaining(line)]));
  });

  it("gives uploads no room of the JSON bodies, and JSON bodies none of the uploads", async () => {
    served = await start();
    const saves = await fill(served, 4, json);
    expect(served.held()).toBe(JSON_LIMIT);
    const over = await send(served.port, "/pass", json, "{}").answer;
    expect([over.status, over.body.details]).toEqual([503, BUDGET_DETAILS.json]);
    expect(over.body.error).toBe(
      "request body not accepted: the JSON bodies and form fields of other requests use up the memory set aside for them",
    );
    expect(served.httpLines()).toEqual([
      expect.objectContaining({
        reason: "body-budget",
        pot: "json",
        bufferedBytes: JSON_LIMIT,
        bufferLimitBytes: JSON_LIMIT,
        hint: "the limit is 4 times maxJsonBodyBytes; raise maxJsonBodyBytes if the server has the memory for it",
      }),
    ]);
    await fill(served, 8, file);
    expect(served.held()).toBe(FILE_LIMIT + JSON_LIMIT);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(1000)).answer).body.details).toEqual(
      BUDGET_DETAILS.files,
    );
    expect((await exchange(served.port, "/pass", { "content-length": 0 }).answer).status).toBe(200);
    served.open();
    expect((await Promise.all(saves.map((save) => save.answer))).every((answer) => answer.status === 200)).toBe(true);
    await holds(served, 0);
    await fill(served, 8, file);
    expect((await send(served.port, "/pass", json, "{}").answer).status).toBe(200);
  });

  it("keeps the room for JSON bodies when the limit is raised", async () => {
    served = await start({ maxBufferedBodyBytes: 2 * FILE_LIMIT + JSON_LIMIT });
    await fill(served, 4, json);
    expect((await send(served.port, "/pass", json, "{}").answer).body.details).toEqual(BUDGET_DETAILS.json);
    await fill(served, 16, file);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(1000)).answer).body.details).toEqual(
      BUDGET_DETAILS.files,
    );
  });

  it("counts the fields of an upload with the JSON bodies, and refuses more of them than one JSON body may have", async () => {
    served = await start();
    await fill(served, 4, file, withField(MAX_JSON));
    expect(served.held()).toBe(4 * withField(MAX_JSON).length);
    expect((await send(served.port, "/pass", json, "{}").answer).body.details).toEqual(BUDGET_DETAILS.json);
    const upload = await send(served.port, "/pass", file, withField(1)).answer;
    expect([upload.status, upload.body.details]).toEqual([503, BUDGET_DETAILS.json]);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY)).answer).status).toBe(200);
    served.open();
    await holds(served, 0);
    const over = await send(served.port, "/pass", file, withField(MAX_JSON / 2, MAX_JSON / 2 + 1)).answer;
    expect([over.status, over.body.error]).toEqual([413, `the fields of the multipart body exceed ${MAX_JSON} bytes`]);
    expect(served.held()).toBe(0);
  });

  it("refuses a body of a type the route does not accept without waiting for it, whatever room is left", async () => {
    served = await start();
    await fill(served, 4, json);
    await fill(served, 8, file);
    const full = served.held();
    const declared = (path: string, contentType: string): Promise<Answer> =>
      exchange(served?.port ?? 0, path, { "content-type": contentType, "content-length": 1000 }).answer;
    const upload = await declared("/note", file.contentType);
    expect([upload.status, upload.body.error]).toEqual([415, "this route does not accept multipart/form-data"]);
    const text = await declared("/note", "text/plain; charset=utf-8");
    expect([text.status, text.body.error]).toEqual([
      415,
      'content type "text/plain" is not supported; send application/json',
    ]);
    expect((await declared("/pass", "text/plain")).body.error).toBe(
      'content type "text/plain" is not supported; send application/json or multipart/form-data',
    );
    const chunked = exchange(
      served.port,
      "/pass",
      { "content-type": "text/plain", "transfer-encoding": "chunked" },
      chunk("a".repeat(1000)),
    );
    expect((await chunked.answer).status).toBe(415);
    expect(served.held()).toBe(full);
    expect(
      (await exchange(served.port, "/note", { "content-type": "text/plain", "content-length": 0 }).answer).status,
    ).toBe(200);
  });

  it("does not start with a limit below one upload of the largest size and the part for JSON, and names the smallest one", async () => {
    await expect(start({ maxBufferedBodyBytes: SMALLEST_LIMIT - 1 })).rejects.toThrow(
      `maxBufferedBodyBytes: must be at least ${SMALLEST_LIMIT} (maxBodyBytes plus 4 times maxJsonBodyBytes), got ${SMALLEST_LIMIT - 1}`,
    );
    served = await start({ maxBufferedBodyBytes: SMALLEST_LIMIT });
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(MAX_BODY)).answer).status).toBe(200);
  });
});

const defaultDeadlines: Array<[string, () => Promise<Served>]> = [
  ["core server with timeouts.requestMs 0", () => coreServer({ deadlineMs: 0 })],
  ["h3 adapter without a deadline option", () => h3Adapter()],
];

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function arrived(target: Served, bytes: number): Promise<void> {
  while (target.held() !== bytes) await new Promise((resolve) => setImmediate(resolve));
}

describe("a stalled body without a configured deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(defaultDeadlines)(
    "fills the part for JSON for 30 s, is answered 408 and gives the room to the next save, %s",
    async (_name, start) => {
      served = await start();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const sent = json.bodyOfBytes(MAX_JSON).slice(0, -1);
      const stalled = Array.from({ length: 4 }, () =>
        exchange(served?.port ?? 0, "/pass", { "content-type": json.contentType, "content-length": MAX_JSON }, sent),
      );
      const statuses: number[] = [];
      for (const { answer } of stalled) void answer.then(({ status }) => statuses.push(status));
      await arrived(served, 4 * sent.length);
      expect((await send(served.port, "/pass", json, json.bodyOfBytes(100)).answer).body.details).toEqual(
        BUDGET_DETAILS.json,
      );
      vi.advanceTimersByTime(29_000);
      await settle();
      expect([served.held(), statuses]).toEqual([4 * sent.length, []]);
      vi.advanceTimersByTime(1000);
      expect(
        (await Promise.all(stalled.map(({ answer }) => answer))).map(({ status, body }) => [status, body.error]),
      ).toEqual(Array.from({ length: 4 }, () => [408, "request body not received within the server timeout"]));
      expect(served.held()).toBe(0);
      expect(
        served
          .httpLines()
          .filter(({ status }) => status === 408)
          .map(({ reason }) => reason),
      ).toEqual(Array.from({ length: 4 }, () => "body not received: request timeout"));
      expect((await send(served.port, "/pass", json, json.bodyOfBytes(MAX_JSON)).answer).status).toBe(200);
    },
  );

  it("holds the part for uploads as long as the host lets the request run, while saves go on, h3 adapter", async () => {
    served = await h3Adapter();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent = file.bodyOfBytes(MAX_BODY).slice(0, -1);
    const stalled = Array.from({ length: 8 }, () =>
      exchange(served?.port ?? 0, "/pass", { "content-type": file.contentType, "content-length": MAX_BODY }, sent),
    );
    await arrived(served, 8 * sent.length);
    vi.advanceTimersByTime(299_000);
    await settle();
    expect(served.held()).toBe(8 * sent.length);
    expect((await send(served.port, "/pass", file, file.bodyOfBytes(1000)).answer).body.details).toEqual(
      BUDGET_DETAILS.files,
    );
    expect((await send(served.port, "/pass", json, json.bodyOfBytes(MAX_JSON)).answer).status).toBe(200);
    for (const { socket } of stalled) socket.destroy();
    await arrived(served, 0);
  });
});
