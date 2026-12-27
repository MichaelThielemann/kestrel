import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the MinIO image of the S3 test run", () => {
  const dockerfile = readFileSync(new URL("./minio/Dockerfile", import.meta.url), "utf8");

  it("pins every base image by tag and digest", () => {
    const from = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    expect(from).toHaveLength(2);
    for (const line of from) expect(line).toMatch(/^FROM [\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}( AS \w+)?$/);
    expect(from[0]).toMatch(/^FROM golang:1\.(?:2[4-9]|[3-9]\d)-alpine@/);
  });

  it("builds one fixed MinIO release from its source without cgo", () => {
    const installs = dockerfile.split("\n").filter((line) => line.includes("go install"));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toMatch(
      /^RUN CGO_ENABLED=0 GOBIN=\/out go install github\.com\/minio\/minio@RELEASE\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/,
    );
  });

  it("is built and started by the S3 script, which never pulls a MinIO image", () => {
    const script = readFileSync(new URL("./s3-minio.mjs", import.meta.url), "utf8");
    expect(script).toContain('new URL("./minio/Dockerfile", import.meta.url)');
    expect(script).toContain('"build"');
    expect(script).not.toMatch(/quay\.io|docker\.io|minio\/minio:/);
  });
});
