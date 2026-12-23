import { describe, it, expect, vi, afterEach } from "vitest";
import { boundaryCast } from "./cast.ts";
import { consoleLogger, localIso } from "./logger.ts";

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

  it("logs a failure outcome as fail(<code>)", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleLogger.step({ runId: "r1", pipeline: "p", step: "s", ms: 1, outcome: "fail(NOT_FOUND)" });
    expect(logLine(logSpy.mock.calls, 0)).toMatchObject({ level: "step", outcome: "fail(NOT_FOUND)" });
  });

  it("keeps time, level and message of the line when the data uses the same keys", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleLogger.error("item could not be saved", { message: "disk full", level: "info", time: "yesterday", id: "a1" });
    const line = logLine(errorSpy.mock.calls, 0);
    expect(line).toMatchObject({ level: "error", message: "item could not be saved", id: "a1" });
    expect(line.time).not.toBe("yesterday");
    expect(line).toMatchObject({ "data.message": "disk full", "data.level": "info", "data.time": "yesterday" });
  });

  it("prints an Error in the data with its name, message, code and stack", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new TypeError("no such file"), { code: "ENOENT", secret: "not printed" });
    consoleLogger.error("item could not be read", { error });
    expect(logLine(errorSpy.mock.calls, 0).error).toEqual({ name: "TypeError", message: "no such file", code: "ENOENT", stack: error.stack });
  });

  it("prints the causes of an Error, the members of an AggregateError and an Error deeper in the data", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const socket = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    consoleLogger.error("item could not be sent", { error: new Error("request failed", { cause: new AggregateError([socket], "no address answered") }), attempts: [{ error: socket }] });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({
      error: { message: "request failed", cause: { name: "AggregateError", message: "no address answered", errors: [{ message: "connect ECONNREFUSED", code: "ECONNREFUSED" }] } },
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
    expect(logLine(errorSpy.mock.calls, 2)).toMatchObject({ size: "11n" });
    expect(logLine(errorSpy.mock.calls, 0)).toMatchObject({ level: "error", message: "item could not be saved", runId: "r1", size: "10n" });
    expect(String(logLine(errorSpy.mock.calls, 0).circular)).toContain("a1");
    expect(logLine(errorSpy.mock.calls, 1)).toMatchObject({ message: "item could not be saved", runId: "r2" });
    expect(String(errorSpy.mock.calls[1]?.[0])).toContain("loops");
  });
});
