#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const packagesDir = fileURLToPath(new URL("../packages", import.meta.url));

function minioTestFiles() {
  return readdirSync(packagesDir)
    .filter((name) => existsSync(join(packagesDir, name, "minio.test.ts")))
    .sort()
    .map((name) => `packages/${name}/minio.test.ts`);
}

const require = createRequire(fileURLToPath(new URL("../packages/blobstore-s3/package.json", import.meta.url)));
const { S3Client, CreateBucketCommand, HeadBucketCommand } = require("@aws-sdk/client-s3");

const RUNTIME = process.env.KESTREL_S3_CONTAINER_RUNTIME ?? "podman";
const PORT = 9000;
const ROOT_USER = "kestrel";
const ROOT_PASSWORD = "kestrel-test-password";
const BUCKET = "kestrel-test";
const CONTAINER_NAME = `kestrel-s3-minio-${process.pid}`;
const ENDPOINT = `http://127.0.0.1:${PORT}`;

const DOCKERFILE = fileURLToPath(new URL("./minio/Dockerfile", import.meta.url));

function minioImage() {
  const dockerfile = readFileSync(DOCKERFILE, "utf8");
  const release = /go install github\.com\/minio\/minio@(RELEASE\.[\w-]+)/.exec(dockerfile)?.[1];
  if (release === undefined) throw new Error("scripts/minio/Dockerfile must install a fixed MinIO release");
  return `kestrel-minio:${release.toLowerCase()}-${createHash("sha256").update(dockerfile).digest("hex").slice(0, 12)}`;
}

function ensureImage(image) {
  if (spawnSync(RUNTIME, ["image", "inspect", image], { stdio: "ignore" }).status === 0) {
    console.log(`== reusing ${image}`);
    return;
  }
  console.log(`== building ${image} from source (scripts/minio/Dockerfile)`);
  run(RUNTIME, ["build", "-t", image, "-f", DOCKERFILE, dirname(DOCKERFILE)]);
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${result.status}`);
  }
  return result;
}

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${ENDPOINT}/minio/health/live`);
      if (res.ok) return;
      // eslint-disable-next-line no-empty -- an unreachable endpoint means the container is not up yet
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`MinIO did not become healthy within ${timeoutMs}ms`);
}

async function ensureBucket() {
  const client = new S3Client({
    region: "us-east-1",
    endpoint: ENDPOINT,
    forcePathStyle: true,
    credentials: { accessKeyId: ROOT_USER, secretAccessKey: ROOT_PASSWORD },
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch (error) {
    if (error.name !== "NotFound" && error.$metadata?.httpStatusCode !== 404) {
      throw new Error(`HeadBucket failed for endpoint ${ENDPOINT}, bucket "${BUCKET}": ${error.message ?? error}`, {
        cause: error,
      });
    }
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
}

async function main() {
  const image = minioImage();
  ensureImage(image);
  console.log(`== starting MinIO container ${CONTAINER_NAME}`);
  run(RUNTIME, [
    "run",
    "-d",
    "--rm",
    "--name",
    CONTAINER_NAME,
    "-p",
    `127.0.0.1:${PORT}:9000`,
    "-e",
    `MINIO_ROOT_USER=${ROOT_USER}`,
    "-e",
    `MINIO_ROOT_PASSWORD=${ROOT_PASSWORD}`,
    image,
    "server",
    "/data",
  ]);

  try {
    console.log("== waiting for MinIO to become healthy");
    await waitForHealth(30_000);

    console.log(`== creating bucket ${BUCKET}`);
    await ensureBucket();

    const files = minioTestFiles();
    console.log(`== running ${files.join(", ")} against MinIO`);
    const env = {
      ...process.env,
      KESTREL_S3_REQUIRED: "1",
      KESTREL_S3_ENDPOINT: ENDPOINT,
      KESTREL_S3_BUCKET: BUCKET,
      KESTREL_S3_ACCESS_KEY: ROOT_USER,
      KESTREL_S3_SECRET_KEY: ROOT_PASSWORD,
    };
    const child = spawn("pnpm", ["vitest", "run", ...files], {
      stdio: "inherit",
      env,
    });
    const exitCode = await new Promise((resolve) => {
      child.on("exit", (code) => resolve(code ?? 1));
    });
    if (exitCode !== 0) {
      throw new Error(`vitest exited with ${exitCode}`);
    }
    console.log("== s3-minio verification passed");
  } finally {
    console.log(`== stopping MinIO container ${CONTAINER_NAME}`);
    spawnSync(RUNTIME, ["stop", CONTAINER_NAME], { stdio: "inherit" });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
