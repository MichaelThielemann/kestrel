import { createHash } from "node:crypto";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { type Err, err, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { BlobInfo, Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

export const DEFAULT_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_ATTEMPTS = 3;

export interface Config {
  bucket: string;
  prefix: string;
  region?: string | undefined;
  endpoint?: string | undefined;
  forcePathStyle?: boolean | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
  /** Milliseconds a connection may take to open and a socket may stay idle before the attempt fails, up to 3 s more from 6000 on; a transfer that keeps moving has no overall limit. */
  timeoutMs?: number | undefined;
  maxAttempts?: number | undefined;
  /** `"WHEN_REQUIRED"` stops the SDK from adding a checksum trailer to uploads; some S3-compatible stores reject or ignore it. */
  requestChecksumCalculation?: "WHEN_SUPPORTED" | "WHEN_REQUIRED" | undefined;
}

export interface S3Like {
  send(
    command: PutObjectCommand | GetObjectCommand | DeleteObjectCommand | ListObjectsV2Command | CopyObjectCommand,
  ): Promise<unknown>;
}

export function clientOptions(config: Config): S3ClientConfig {
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const options: S3ClientConfig = {
    maxAttempts: config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    requestHandler: { connectionTimeout: timeout, socketTimeout: timeout },
  };
  if (config.region !== undefined) options.region = config.region;
  if (config.endpoint !== undefined) options.endpoint = config.endpoint;
  if (config.forcePathStyle !== undefined) options.forcePathStyle = config.forcePathStyle;
  if (config.requestChecksumCalculation !== undefined)
    options.requestChecksumCalculation = config.requestChecksumCalculation;
  if (config.accessKeyId !== undefined && config.secretAccessKey !== undefined) {
    options.credentials = { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey };
  }
  return options;
}

export function createClient(config: Config): S3Client {
  return new S3Client(clientOptions(config));
}

export interface BlobstoreS3 extends Blobstore {
  close(): void;
}

const HASH_SLICE_BYTES = 1024 * 1024;
const MINIO_PART_BYTES = 255;

async function payloadHash(data: Uint8Array): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < data.byteLength; offset += HASH_SLICE_BYTES) {
    if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    hash.update(data.subarray(offset, offset + HASH_SLICE_BYTES));
  }
  return hash.digest("hex");
}

const hasHeaders = (request: unknown): request is { headers: Record<string, string> } =>
  typeof request === "object" &&
  request !== null &&
  "headers" in request &&
  typeof request.headers === "object" &&
  request.headers !== null;

async function putCommand(
  input: ConstructorParameters<typeof PutObjectCommand>[0] & { Body: Uint8Array },
): Promise<PutObjectCommand> {
  const command = new PutObjectCommand(input);
  const hash = await payloadHash(input.Body);
  command.middlewareStack.add(
    (next) => async (args) => {
      if (hasHeaders(args.request)) args.request.headers["x-amz-content-sha256"] = hash;
      return next(args);
    },
    { step: "build", name: "payloadHashMiddleware" },
  );
  return command;
}

function nameAndStatus(cause: unknown): { name?: string; $metadata?: { httpStatusCode?: number } } {
  return typeof cause === "object" && cause !== null ? cause : {};
}

export function createBlobstoreS3(config: Config, client: S3Like = createClient(config)): BlobstoreS3 {
  const fullKey = (key: string): string => {
    if (key === "" || key.startsWith("/")) throw new Error(`blobstore/s3: invalid key ${JSON.stringify(key)}`);
    return config.prefix + key;
  };

  const causeOf = (key: string, cause: unknown): unknown =>
    nameAndStatus(cause).name === "XMinioInvalidObjectName" &&
    key.split("/").some((part) => Buffer.byteLength(part) > MINIO_PART_BYTES)
      ? Object.assign(new Error(`a part of the key is above ${MINIO_PART_BYTES} bytes`, { cause }), {
          details: { reason: "storage-name-too-long" },
        })
      : cause;
  const failed = (what: string, call: string, cause: unknown): Err<BlobstoreError> =>
    err(storageFailure(`blobstore/s3: ${what}`, cause, { call }));

  return {
    close() {
      if (client instanceof S3Client) client.destroy();
    },
    async put(key, data, options = {}): Promise<Result<void, BlobstoreError>> {
      const command = await putCommand({
        Bucket: config.bucket,
        Key: fullKey(key),
        Body: data,
        ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
      });
      try {
        await client.send(command);
        return ok();
      } catch (cause) {
        return failed(
          "could not write the file",
          `PutObject ${JSON.stringify(fullKey(key))}`,
          causeOf(fullKey(key), cause),
        );
      }
    },
    async get(key): Promise<Result<Uint8Array | null, BlobstoreError>> {
      const command = new GetObjectCommand({ Bucket: config.bucket, Key: fullKey(key) });
      try {
        const out = boundaryCast<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>(
          await client.send(command),
          "host",
        );
        return ok(out.Body ? await out.Body.transformToByteArray() : null);
      } catch (cause) {
        const known = causeOf(fullKey(key), cause);
        if (
          cause instanceof NoSuchKey ||
          nameAndStatus(cause).name === "NoSuchKey" ||
          storageReasonOf(known) === "storage-name-too-long"
        )
          return ok(null);
        return failed("could not read the file", `GetObject ${JSON.stringify(fullKey(key))}`, known);
      }
    },
    async remove(key): Promise<Result<void, BlobstoreError>> {
      const command = new DeleteObjectCommand({ Bucket: config.bucket, Key: fullKey(key) });
      try {
        await client.send(command);
        return ok();
      } catch (cause) {
        const known = causeOf(fullKey(key), cause);
        if (
          cause instanceof NoSuchKey ||
          nameAndStatus(cause).name === "NoSuchKey" ||
          storageReasonOf(known) === "storage-name-too-long"
        )
          return ok();
        return failed("could not remove the file", `DeleteObject ${JSON.stringify(fullKey(key))}`, known);
      }
    },
    async move(from, to): Promise<Result<void, BlobstoreError>> {
      const source = fullKey(from);
      const copySource = `${config.bucket}/${source.split("/").map(encodeURIComponent).join("/")}`;
      const target = fullKey(to);
      const copy = new CopyObjectCommand({
        Bucket: config.bucket,
        Key: target,
        CopySource: copySource,
        MetadataDirective: "COPY",
      });
      const copyCall = `CopyObject ${JSON.stringify(source)} to ${JSON.stringify(target)}`;
      try {
        await client.send(copy);
      } catch (cause) {
        const { name, $metadata } = nameAndStatus(cause);
        if (name === "NoSuchKey" || (name !== "NoSuchBucket" && $metadata?.httpStatusCode === 404))
          return err(
            failure("NOT_FOUND", "blobstore/s3: the file to move was not found", {
              cause: new Error(copyCall, { cause }),
            }),
          );
        return failed("could not move the file", copyCall, cause);
      }
      try {
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: source }));
      } catch (cause) {
        return failed(
          "copied the file, could not remove the original",
          `DeleteObject ${JSON.stringify(source)}, copied to ${JSON.stringify(target)}`,
          cause,
        );
      }
      return ok();
    },
    async list(prefix): Promise<Result<BlobInfo[], BlobstoreError>> {
      const out: BlobInfo[] = [];
      let token: string | undefined;
      do {
        const command = new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: config.prefix + prefix,
          ContinuationToken: token,
        });
        let answer: unknown;
        try {
          answer = await client.send(command);
        } catch (cause) {
          return failed("could not list the files", `ListObjectsV2 ${JSON.stringify(config.prefix + prefix)}`, cause);
        }
        const page = boundaryCast<{
          Contents?: Array<{ Key?: string; Size?: number }>;
          NextContinuationToken?: string;
        }>(answer, "host");
        for (const item of page.Contents ?? []) {
          if (item.Key === undefined) continue;
          out.push({ key: item.Key.slice(config.prefix.length), size: item.Size ?? 0 });
        }
        token = page.NextContinuationToken;
      } while (token);
      return ok(out.sort((a, b) => a.key.localeCompare(b.key)));
    },
  };
}
