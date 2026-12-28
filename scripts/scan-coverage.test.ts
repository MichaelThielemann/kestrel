import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { apiAnswers, attackRules, endOf, withStoredIds, type Operation } from "./scan-coverage.ts";

const line = (method: string, status: number, pipeline: string): string =>
  `${JSON.stringify({ level: "info", message: "http", method, path: "/x", pipeline, status })}\n`;

describe("what a security scan reached", () => {
  it("counts the API answers behind the start by method and status, and names the writes that were carried out", () => {
    const log = join(tempDir("scan-coverage-"), "server.log");
    writeFileSync(log, line("POST", 200, "login"));
    const start = endOf(log);
    const scanned = [line("GET", 200, "listPages"), line("POST", 200, "createPage"), line("POST", 403, "createUser")];
    writeFileSync(log, `not JSON "message":"http"\n${scanned.join("")}`, { flag: "a" });
    expect(apiAnswers(log, start)).toEqual({
      requests: 3,
      statuses: { "200": 2, "403": 1 },
      methods: { GET: { "200": 1 }, POST: { "200": 1, "403": 1 } },
      writingPipelines: ["createPage"],
    });
  });

  it("is empty for a log that does not exist yet", () => {
    expect(endOf(join(tempDir("scan-coverage-"), "server.log"))).toBe(0);
  });

  it("tells the attack rules that finished from those that did not, with the reason", () => {
    const host = "http://127.0.0.1:3280";
    const log = [
      `HostProcess - completed host/plugin ${host} | SqlInjectionScanRule in 1.2s with 40 message(s) sent and 0 alert(s) raised.`,
      `HostProcess - skipped plugin [no service is selected] ${host} | Log4ShellScanRule in 0s with 0 message(s) sent`,
    ].join("\n");
    expect(attackRules(log)).toEqual({
      completed: { SqlInjectionScanRule: 40 },
      cut: [{ rule: "Log4ShellScanRule", reason: "no service is selected" }],
    });
  });

  it("puts the ids of stored records into every path but that of a DELETE", () => {
    const id = { in: "path", name: "id" };
    const locale = { in: "query", name: "locale" };
    const operations: Record<string, Operation> = { get: { parameters: [id, locale] }, delete: { parameters: [id] } };
    const document = { paths: { "/pages/{id}": operations, "/users/{id}": { get: { parameters: [id] } } } };
    expect(withStoredIds(document, { pages: "p1", revision: "r1" })).toEqual({
      paths: {
        "/pages/p1": { get: { parameters: [locale] } },
        "/pages/{id}": { delete: { parameters: [id] } },
        "/users/{id}": { get: { parameters: [id] } },
      },
    });
  });
});
