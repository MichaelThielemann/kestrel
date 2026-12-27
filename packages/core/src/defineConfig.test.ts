import { describe, expect, it } from "vitest";
import { configSchema } from "./defineConfig.ts";

describe("configSchema defaults", () => {
  it("fills an omitted http block with every default, nested objects included", () => {
    const http = configSchema.parse({ modules: [], triggers: [] }).http;
    expect(http).toMatchObject({
      port: 3000,
      host: "127.0.0.1",
      trustProxy: false,
      inlineTypes: [],
      healthPath: "/health",
    });
    expect(http?.multipart).toEqual({ maxParts: 120, maxFiles: 20, maxFields: 100 });
    expect(http?.timeouts).toEqual({ requestMs: 30_000, headersMs: 10_000, keepAliveMs: 5_000 });
  });

  it("fills the nested defaults below an http block that leaves them out", () => {
    const http = configSchema.parse({ modules: [], triggers: [], http: { port: 4000 } }).http;
    expect(http).toMatchObject({
      port: 4000,
      multipart: { maxParts: 120, maxFiles: 20, maxFields: 100 },
      timeouts: { requestMs: 30_000, headersMs: 10_000, keepAliveMs: 5_000 },
    });
  });

  it("refuses a maxBufferedBodyBytes below maxBodyBytes and the reserve, judged with the other limits of the block", () => {
    const problems = (http: Record<string, unknown>) =>
      configSchema
        .safeParse({ modules: [], triggers: [], http })
        .error?.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    expect(problems({ maxBufferedBodyBytes: 14_680_063 })).toEqual([
      "http.maxBufferedBodyBytes: must be at least 14680064 (maxBodyBytes plus 4 times maxJsonBodyBytes), got 14680063",
    ]);
    expect(problems({ maxBufferedBodyBytes: 14_680_064 })).toBeUndefined();
    expect(problems({ maxBodyBytes: 100, maxJsonBodyBytes: 10, maxBufferedBodyBytes: 140 })).toBeUndefined();
    expect(problems({ maxBodyBytes: 200 * 1024 * 1024 })).toBeUndefined();
  });

  it("keeps an explicit null http block", () => {
    expect(configSchema.parse({ modules: [], triggers: [], http: null }).http).toBeNull();
  });
});

describe("configSchema stepLog", () => {
  it("defaults to all", () => {
    expect(configSchema.parse({ modules: [], triggers: [] }).stepLog).toBe("all");
  });

  it("accepts all, errors and off", () => {
    for (const stepLog of ["all", "errors", "off"] as const) {
      expect(configSchema.parse({ modules: [], triggers: [], stepLog }).stepLog).toBe(stepLog);
    }
  });

  it("rejects sampled and any other value", () => {
    expect(configSchema.safeParse({ modules: [], triggers: [], stepLog: "sampled" }).success).toBe(false);
    expect(configSchema.safeParse({ modules: [], triggers: [], stepLog: true }).success).toBe(false);
  });
});
