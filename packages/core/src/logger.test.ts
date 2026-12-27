import { inspect } from "node:util";
import { describe, it, expect, vi, afterEach } from "vitest";
import { boundaryCast } from "./cast.ts";
import { failure } from "./errors.ts";
import { consoleLogger, errorData, localIso } from "./logger.ts";
import { QUOTA_ERRNO, quotaError } from "../../../test-fixtures/quotaError.ts";

function logLine(calls: unknown[][], index: number): Record<string, unknown> {
  return boundaryCast<Record<string, unknown>>(JSON.parse(String(calls[index]?.[0])), "json");
}

describe("localIso", () => {
  it("formats with milliseconds and the local UTC offset", () => {
    const date = new Date(2026, 7, 29, 21, 45, 12, 345);
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutes);
    const pad = (n: number) => String(n).padStart(2, "0");
    const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
    expect(localIso(date)).toBe(`2026-08-29T21:45:12.345${offset}`);
  });
});

describe("consoleLogger", () => {
  const fixedDate = new Date(2026, 7, 29, 21, 45, 12, 345);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("puts time as the first key on step/info/error lines", () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedDate);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    consoleLogger.step({ runId: "r1", pipeline: "p", step: "s", ms: 1, outcome: "ok" });
    consoleLogger.info("hello", { a: 1 });
    consoleLogger.error("oops", { b: 2 });

    const stepLine = logLine(logSpy.mock.calls, 0);
    const infoLine = logLine(logSpy.mock.calls, 1);
    const errorLine = logLine(errorSpy.mock.calls, 0);

    expect(Object.keys(stepLine)[0]).toBe("time");
    expect(Object.keys(infoLine)[0]).toBe("time");
    expect(Object.keys(errorLine)[0]).toBe("time");
    expect(stepLine.time).toBe(localIso(fixedDate));
    expect(infoLine).toMatchObject({ level: "info", message: "hello", a: 1 });
    expect(errorLine).toMatchObject({ level: "error", message: "oops", b: 2 });
  });

  it("writes the characters a terminal or a line reader acts on as escapes, wherever they stand, and the line reads back as given", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const acting = [...Array.from({ length: 33 }, (_, i) => String.fromCodePoint(0x7f + i)), "\u2028", "\u2029"];
    const text = `a${acting.join("b")}\u001b[2J\u0000\r\nc`;
    const key = "k\u009b\u2028\u001b[2J";
    consoleLogger.error(text, { [key]: text, nested: [{ [key]: text }], error: new Error(text) });
    consoleLogger.step({ runId: text, pipeline: text, step: text, ms: 1, outcome: "ok" });
    for (const line of [String(errorSpy.mock.calls[0]?.[0]), String(logSpy.mock.calls[0]?.[0])])
      expect(line).toMatch(/^[^\p{Cc}\u2028\u2029]+$/u);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("\\u009b");
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({
      message: text,
      [key]: text,
      nested: [{ [key]: text }],
      error: { message: text },
    });
    expect(logLine(logSpy.mock.calls, 0)).toMatchObject({ runId: text, pipeline: text, step: text });
  });

  it("logs a failure outcome as fail(<code>)", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleLogger.step({ runId: "r1", pipeline: "p", step: "s", ms: 1, outcome: "fail(NOT_FOUND)" });
    expect(logLine(logSpy.mock.calls, 0)).toMatchObject({ level: "step", outcome: "fail(NOT_FOUND)" });
  });

  it("keeps time, level and message of the line when the data uses the same keys", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleLogger.error("item could not be saved", {
      message: "disk full",
      level: "info",
      time: "yesterday",
      id: "a1",
    });
    const line = logLine(errorSpy.mock.calls, 0);
    expect(line).toMatchObject({ level: "error", message: "item could not be saved", id: "a1" });
    expect(line.time).not.toBe("yesterday");
    expect(line).toMatchObject({ "data.message": "disk full", "data.level": "info", "data.time": "yesterday" });
  });

  it("prints an Error in the data with its name, message, code and stack", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new TypeError("no such file"), { code: "ENOENT", secret: "not printed" });
    consoleLogger.error("item could not be read", { error });
    expect(logLine(errorSpy.mock.calls, 0).error).toEqual({
      name: "TypeError",
      message: "no such file",
      code: "ENOENT",
      stack: error.stack,
    });
  });

  it("prints the system call, the path and the storage's request id of an Error, and no other member", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = Object.assign(new Error("no such file"), {
      errno: -2,
      code: "ENOENT",
      syscall: "open",
      path: "/srv/files/a.jpg",
      dest: "x",
    });
    const denied = Object.assign(new Error("denied"), {
      $metadata: { httpStatusCode: 403, requestId: "4442587FB7D0A2F9", attempts: 1 },
      $response: { headers: { authorization: "s3cret" } },
      config: { token: "s3cret" },
    });
    consoleLogger.error("item could not be read", { error: missing, other: denied });
    const line = logLine(errorSpy.mock.calls, 0);
    expect(line.error).toEqual({
      name: "Error",
      message: "no such file",
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/srv/files/a.jpg",
      stack: missing.stack,
    });
    expect(line.other).toEqual({
      name: "Error",
      message: "denied",
      $metadata: { httpStatusCode: 403, requestId: "4442587FB7D0A2F9" },
      stack: denied.stack,
    });
  });

  it("prints the name the system gives an error number Node has none for", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = quotaError();
    consoleLogger.error("item could not be saved", { error });
    expect(logLine(errorSpy.mock.calls, 0).error).toEqual({
      name: "Error",
      message: "UNKNOWN: unknown error, write",
      code: "EDQUOT",
      errno: QUOTA_ERRNO,
      syscall: "write",
      stack: error.stack,
    });
  });

  it("prints a cause that is no Error by its type, its message and its code, and a failure under its own keys", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = { message: "no", code: "E_NO", token: "s3cret" };
    consoleLogger.error("item could not be sent", {
      foreign: new Error("a", { cause: request }),
      members: new AggregateError([request, "late"], "b"),
      failed: new Error("c", {
        cause: failure("TRANSIENT", "store busy", { details: { reason: "storage-busy", path: "/srv" }, hint: "wait" }),
      }),
    });
    const line = logLine(errorSpy.mock.calls, 0);
    expect(line.foreign).toMatchObject({ cause: "Object: no (E_NO)" });
    expect(line.members).toMatchObject({ errors: ["Object: no (E_NO)", "late"] });
    expect(boundaryCast<{ cause: unknown }>(line.failed, "json").cause).toEqual({
      error: "store busy",
      code: "TRANSIENT",
      reason: "storage-busy",
      hint: "wait",
    });
    expect(JSON.stringify(line)).not.toContain("s3cret");
  });

  it("writes a line of bounded length for causes in a circle and for texts of any length", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = new Error(`first ${"x".repeat(200_000)}`);
    first.cause = new Error(`second ${"y".repeat(200_000)}`, { cause: first });
    const all = new AggregateError([], "all failed");
    all.errors = Array.from({ length: 50 }, () => all);
    consoleLogger.error("item could not be saved", { error: first, runId: "r1" });
    consoleLogger.error("item could not be saved", { error: all, runId: "r2" });
    for (const [index, runId] of ["r1", "r2"].entries()) {
      expect(logLine(errorSpy.mock.calls, index)).toMatchObject({ message: "item could not be saved", runId });
      expect(String(errorSpy.mock.calls[index]?.[0]).length).toBeLessThan(400_000);
    }
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({ error: { cause: { name: "Error" } } });
  });

  describe("prints an Error by its fixed members alone", () => {
    const thrower = () => {
      throw new Error("from the value");
    };
    const refused = () =>
      Object.assign(new Error("request refused"), {
        code: "E_REFUSED",
        config: { headers: { Authorization: "s3cret" } },
      });
    const fields = {
      name: "Error",
      message: "request refused",
      code: "E_REFUSED",
      stack: expect.any(String) as unknown,
    };
    const circle: Record<string, unknown> = { id: "a1" };
    circle.back = [circle];
    const withGetter = Object.defineProperty({ id: "a1" }, "body", { get: thrower, enumerable: true });
    const cases: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
      "in a value that holds a BigInt as well": [
        { batch: { bytes: 1n, failures: [refused()] } },
        { batch: { bytes: "1", failures: [fields] } },
      ],
      "beside a BigInt": [
        { bytes: 1n, failures: [refused()] },
        { bytes: "1", failures: [fields] },
      ],
      "beside a value with a getter that throws": [
        { request: withGetter, failures: [refused()] },
        { request: { id: "a1", body: "unreadable value" }, failures: [fields] },
      ],
      "beside a getter of the data itself that throws": [
        Object.defineProperty({ failures: [refused()] }, "body", { get: thrower, enumerable: true }),
        { body: "unreadable value", failures: [fields] },
      ],
      "inside a circle": [
        { circle: Object.assign(circle, { error: refused() }) },
        { circle: { id: "a1", back: ["[circular]"], error: fields } },
      ],
      "with a toJSON of its own": [
        {
          error: Object.assign(refused(), { toJSON: () => ({ token: "s3cret" }) }),
          text: Object.assign(refused(), { toJSON: () => "s3cret" }),
        },
        { error: fields, text: fields },
      ],
      "that a toJSON answers with": [
        { wrapped: { toJSON: () => refused() }, deeper: { toJSON: () => ({ error: refused() }) } },
        { wrapped: fields, deeper: { error: fields } },
      ],
    };
    it.each(Object.entries(cases))("%s", (_name, [data, expected]) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      consoleLogger.error("item could not be sent", data);
      expect(logLine(errorSpy.mock.calls, 0)).toEqual({
        time: expect.any(String) as unknown,
        level: "error",
        message: "item could not be sent",
        ...expected,
      });
      expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain("s3cret");
    });
  });

  it("prints an Error given as the data itself by its fixed members alone", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const data = Object.assign(new Error("request refused"), { code: "E_REFUSED", config: { token: "s3cret" } });
    consoleLogger.error("item could not be sent", boundaryCast<Record<string, unknown>>(data, "host"));
    expect(logLine(errorSpy.mock.calls, 0)).toEqual({
      time: expect.any(String) as unknown,
      level: "error",
      message: "item could not be sent",
      "data.message": "request refused",
      name: "Error",
      code: "E_REFUSED",
      stack: data.stack,
    });
  });

  it("prints a failure as its log data, so a cause that is no Error shows its type, message and code only", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = failure("TRANSIENT", "store busy", {
      cause: { message: "no", code: "E_NO", token: "s3cret" },
      details: { reason: "storage-busy", path: "/srv" },
      hint: "wait",
    });
    consoleLogger.error("item could not be saved", { error: refused, list: [{ refused }], runId: "r1" });
    const data = {
      error: "store busy",
      cause: "Object: no (E_NO)",
      code: "TRANSIENT",
      reason: "storage-busy",
      hint: "wait",
    };
    expect(logLine(errorSpy.mock.calls, 0)).toEqual({
      time: expect.any(String) as unknown,
      level: "error",
      message: "item could not be saved",
      error: data,
      list: [{ refused: data }],
      runId: "r1",
    });
  });

  it("prints a failure passed as the data itself as its log data, beside the ids it stands with", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = failure("TRANSIENT", "store busy", {
      cause: { message: "no", code: "E_NO", token: "s3cret" },
      details: { reason: "storage-busy", path: "/srv" },
      hint: "wait",
    });
    consoleLogger.error("item could not be saved", { runId: "r1", ...refused, requestId: "req-7" });
    expect(logLine(errorSpy.mock.calls, 0)).toEqual({
      time: expect.any(String) as unknown,
      level: "error",
      message: "item could not be saved",
      runId: "r1",
      requestId: "req-7",
      error: "store busy",
      cause: "Object: no (E_NO)",
      code: "TRANSIENT",
      reason: "storage-busy",
      hint: "wait",
    });
  });

  it("keeps the ids and the failure whole when members of any size stand before or between them, in the order given", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rows = Array.from({ length: 20_000 }, (_, index) => ({ id: index }));
    const failed = failure("TRANSIENT", "store busy", {
      cause: new Error("disk full"),
      details: { reason: "storage-full" },
      hint: "free space",
    });
    consoleLogger.error("items could not be saved", {
      rows,
      runId: "r1",
      note: "x",
      requestId: "req-7",
      ...errorData(failed),
      more: 1,
    });
    const line = logLine(errorSpy.mock.calls, 0);
    expect(line).toMatchObject({ runId: "r1", requestId: "req-7", ...errorData(failed), "[cut]": 2 });
    expect(Object.keys(line)).toEqual([
      "time",
      "level",
      "message",
      "rows",
      "runId",
      "[cut]",
      "requestId",
      "error",
      "cause",
      "code",
      "reason",
      "hint",
      "stack",
    ]);
    expect(String(errorSpy.mock.calls[0]?.[0]).length).toBeLessThan(66_000);
  });

  it("prints bytes as their number", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleLogger.error("x", {
      file: Buffer.from("s3cret"),
      part: { data: new Uint8Array(3), view: new DataView(new ArrayBuffer(8)) },
    });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({
      file: "6 bytes",
      part: { data: "3 bytes", view: "8 bytes" },
    });
  });

  it("writes the line for data that is null, no object or refuses to be read, and for a message that is no text", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrower = () => {
      throw new Error("from the value");
    };
    const proxy = new Proxy({}, { get: thrower, getPrototypeOf: thrower, ownKeys: thrower });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const data of [null, "disk full", proxy, revoked.proxy])
      consoleLogger.error("item could not be saved", boundaryCast<Record<string, unknown>>(data, "host"));
    const line = { time: expect.any(String) as unknown, level: "error", message: "item could not be saved" };
    for (const message of [null, new Error("denied")])
      consoleLogger.error(boundaryCast<string>(message, "host"), { runId: "r1" });
    expect(
      errorSpy.mock.calls.splice(4).map(([text]) => boundaryCast<unknown>(JSON.parse(String(text)), "json")),
    ).toMatchObject([
      { message: null, runId: "r1" },
      { message: { message: "denied" }, runId: "r1" },
    ]);
    expect(errorSpy.mock.calls.map((_call, index) => logLine(errorSpy.mock.calls, index))).toEqual([
      line,
      { ...line, data: "disk full" },
      { ...line, data: "unreadable value" },
      { ...line, data: "unreadable value" },
    ]);
  });

  describe("writes a line of bounded length with bounded work", () => {
    const shared = (levels: number): unknown => {
      let value: unknown = { id: "a1" };
      for (let level = 0; level < levels; level += 1) value = { left: value, right: value };
      return value;
    };
    const cases: Record<string, [size: number, of: (size: number) => unknown]> = {
      "references shared on every level": [40, shared],
      "a list without end": [2_000_000, (size) => Array.from({ length: size }, () => ({}))],
      "a list of empty places": [2 ** 32 - 1, (size) => Object.assign([], { length: size })],
      "many members": [
        200_000,
        (size) => Object.fromEntries(Array.from({ length: size }, (_, index) => [`k${index}`, index])),
      ],
      "a long text": [5_000_000, (size) => "x".repeat(size)],
      "a text that JSON writes longer": [5_000_000, (size) => "\u0001".repeat(size)],
      "a text the line escapes": [5_000_000, (size) => "\u009b".repeat(size)],
      "a text whose beginning JSON writes longer": [5_000_000, (size) => "\u0001".repeat(32_000) + "x".repeat(size)],
      "short texts that JSON writes longer": [5000, (size) => Array.from({ length: size }, () => "\u0001".repeat(150))],
      "members with long names": [
        500,
        (size) =>
          Object.fromEntries(Array.from({ length: size }, (_, index) => [`${index}${"\u0001".repeat(5000)}`, index])),
      ],
      "long numbers": [50_000, (size) => Array.from({ length: size }, (_, index) => -(index + 0.1) * 1e-100)],
      "many errors": [1000, (size) => Array.from({ length: size }, () => new Error("y".repeat(50_000)))],
    };
    function printed(message: string, value: unknown): { reads: number; characters: number } {
      let reads = 0;
      let characters = 0;
      const watched =
        typeof value !== "object" || value === null
          ? value
          : new Proxy(value, { get: (target, key): unknown => ((reads += 1), Reflect.get(target, key)) });
      const stringify = JSON.stringify.bind(JSON);
      const spy = vi.spyOn(JSON, "stringify").mockImplementation((data: unknown) => {
        if (typeof data === "string") characters += data.length;
        return stringify(data);
      });
      try {
        consoleLogger.error(message, { runId: "r1", value: watched, after: "not reached" });
      } finally {
        spy.mockRestore();
      }
      return { reads, characters };
    }

    it.each(Object.entries(cases))(
      "for %s",
      (_name, [size, of]) => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const work = printed("item could not be saved", of(size));
        expect(work.reads).toBeLessThan(100_000);
        expect(work.characters).toBeLessThan(400_000);
        expect(String(errorSpy.mock.calls[0]?.[0]).length).toBeLessThan(66_000);
        const line = logLine(errorSpy.mock.calls, 0);
        expect(line).toMatchObject({ level: "error", message: "item could not be saved", runId: "r1" });
        expect(JSON.stringify(line)).toMatch(/\[cut\]|more characters/);
        expect(line.after).not.toBe("not reached");
      },
      120_000,
    );

    it("without a fixed delay per line", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const durations = [0, 1, 2, 3, 4].map(() => {
        const started = performance.now();
        consoleLogger.error("item could not be saved", { runId: "r1" });
        return performance.now() - started;
      });
      expect(Math.min(...durations)).toBeLessThan(250);
    });

    it("for a message of any length", () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      consoleLogger.error("x".repeat(5_000_000), { runId: "r1" });
      expect(String(errorSpy.mock.calls[0]?.[0]).length).toBeLessThan(66_000);
    });
  });

  it("keeps a member called __proto__ under data.__proto__", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleLogger.error("x", {
      sent: boundaryCast<unknown>(JSON.parse('{"__proto__":{"admin":true},"id":"a1"}'), "json"),
    });
    expect(logLine(errorSpy.mock.calls, 0).sent).toEqual({ "data.__proto__": { admin: true }, id: "a1" });
  });

  it("prints data as JSON.stringify does where nothing stands in the way", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const shared = { n: 1 };
    const data = {
      at: new Date(0),
      url: new URL("https://example.com/a"),
      list: [1, undefined, () => 1, null, shared],
      nested: { shared, gone: undefined, run: () => 1, "": false },
      map: new Map([["a", 1]]),
    };
    consoleLogger.error("x", data);
    const { time, level, message, ...rest } = logLine(errorSpy.mock.calls, 0);
    expect([typeof time, level, message]).toEqual(["string", "error", "x"]);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(data));
  });

  it("cuts every text of an Error and ends at data that is nested without end", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const long = "x".repeat(200_000);
    const error = Object.assign(new Error("a"), {
      name: long,
      code: long,
      syscall: long,
      path: long,
      $metadata: { requestId: long },
    });
    const endless = (): object => Object.defineProperty({}, "next", { get: endless, enumerable: true });
    consoleLogger.error("item could not be read", { error, endless: endless() });
    expect(String(errorSpy.mock.calls[0]?.[0]).length).toBeLessThan(50_000);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("[object]");
  });

  it("writes the line also when a value in the data throws while it is read", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrower = () => {
      throw new Error("from the value");
    };
    const refusing = new Proxy({}, { get: thrower, getPrototypeOf: thrower, ownKeys: thrower });
    const error = Object.defineProperty(new Error("disk full"), "cause", { get: thrower });
    consoleLogger.error("item could not be saved", { error, runId: "r1" });
    consoleLogger.error("item could not be saved", {
      error: Object.assign(new Error("denied"), { token: "s3cret" }),
      printed: { toJSON: thrower, [inspect.custom]: thrower },
      refusing,
      runId: "r2",
    });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({ runId: "r1", error: { message: "disk full" } });
    expect(logLine(errorSpy.mock.calls, 1)).toMatchObject({
      runId: "r2",
      error: { message: "denied" },
      printed: "unreadable value",
      refusing: "unreadable value",
    });
    expect(String(errorSpy.mock.calls[1]?.[0])).not.toContain("s3cret");
  });

  it("prints the causes of an Error, the members of an AggregateError and an Error deeper in the data", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const socket = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    consoleLogger.error("item could not be sent", {
      error: new Error("request failed", { cause: new AggregateError([socket], "no address answered") }),
      attempts: [{ error: socket }],
    });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({
      error: {
        message: "request failed",
        cause: {
          name: "AggregateError",
          message: "no address answered",
          errors: [{ message: "connect ECONNREFUSED", code: "ECONNREFUSED" }],
        },
      },
      attempts: [{ error: { message: "connect ECONNREFUSED" } }],
    });
  });

  it("still writes one line for data that JSON cannot hold", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const circular: Record<string, unknown> = { id: "a1" };
    circular.self = circular;
    const loop = new Error("loops");
    loop.cause = { loop };
    consoleLogger.error("item could not be saved", { circular, size: 10n, runId: "r1" });
    consoleLogger.error("item could not be saved", { error: loop, runId: "r2" });
    consoleLogger.error("item could not be saved", { size: 11n });
    expect(errorSpy).toHaveBeenCalledTimes(3);
    expect(logLine(errorSpy.mock.calls, 2)).toMatchObject({ size: "11" });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({
      level: "error",
      message: "item could not be saved",
      runId: "r1",
      size: "10",
      circular: { id: "a1", self: "[circular]" },
    });
    expect(logLine(errorSpy.mock.calls, 1)).toMatchObject({ message: "item could not be saved", runId: "r2" });
    expect(String(errorSpy.mock.calls[1]?.[0])).toContain("loops");
  });
});
