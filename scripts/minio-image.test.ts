import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the MinIO image of the S3 test run", () => {
  const dockerfile = readFileSync(new URL("./minio/Dockerfile", import.meta.url), "utf8");

  it("is pinned by release tag and digest in one FROM line", () => {
    const from = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    expect(from).toHaveLength(1);
    expect(from[0]).toMatch(/^FROM quay\.io\/minio\/minio:RELEASE\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z@sha256:[0-9a-f]{64}$/);
  });

  it("is the one the S3 script starts, never an unpinned tag", () => {
    const script = readFileSync(new URL("./s3-minio.mjs", import.meta.url), "utf8");
    expect(script).toContain('new URL("./minio/Dockerfile", import.meta.url)');
    expect(script).not.toContain("minio:latest");
  });
});
