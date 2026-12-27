import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { MemoryBucket } from "./memoryStore.ts";

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks);
}

function answer(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { "content-type": "application/xml" });
  response.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
}

/** An S3-compatible HTTP server over `bucket`, serving the bucket called `name` with path-style addressing. */
export function s3Server(bucket: MemoryBucket, name: string): Server {
  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const [, bucketName = "", ...rest] = url.pathname.split("/");
      const key = rest.map(decodeURIComponent).join("/");
      const data = await body(request);
      if (bucketName !== name) return answer(response, 404, "NoSuchBucket");
      const object = bucket.objects.get(key);
      const headers = (o: NonNullable<typeof object>) => ({
        etag: `"${o.etag}"`,
        "content-length": String(o.data.byteLength),
        "last-modified": new Date(o.lastModified).toUTCString(),
        "content-type": o.contentType ?? "application/octet-stream",
      });
      if (key === "") {
        if (request.method === "HEAD") return response.writeHead(200).end();
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...bucket.objects].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
        const items = contents
          .map(
            ([k, o]) =>
              `<Contents><Key>${xml(k)}</Key><LastModified>${new Date(o.lastModified).toISOString()}</LastModified><ETag>"${o.etag}"</ETag><Size>${o.data.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
          )
          .join("");
        response.writeHead(200, { "content-type": "application/xml" });
        return response.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${name}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
        );
      }
      switch (request.method) {
        case "GET":
        case "HEAD": {
          if (object === undefined)
            return request.method === "HEAD" ? response.writeHead(404).end() : answer(response, 404, "NoSuchKey");
          const ifMatch = request.headers["if-match"];
          if (typeof ifMatch === "string" && ifMatch.replaceAll('"', "") !== object.etag)
            return answer(response, 412, "PreconditionFailed");
          response.writeHead(200, headers(object));
          return response.end(request.method === "HEAD" ? undefined : Buffer.from(object.data));
        }
        case "PUT": {
          if (request.headers["if-none-match"] === "*" && object !== undefined)
            return answer(response, 412, "PreconditionFailed");
          const source = request.headers["x-amz-copy-source"];
          if (typeof source === "string") {
            const from = decodeURIComponent(source.replace(/^\//, "")).slice(name.length + 1);
            const copied = bucket.objects.get(from);
            if (copied === undefined) return answer(response, 404, "NoSuchKey");
            const condition = request.headers["x-amz-copy-source-if-match"];
            if (typeof condition === "string" && condition.replaceAll('"', "") !== copied.etag)
              return answer(response, 412, "PreconditionFailed");
            bucket.write(key, copied.data, "copy", copied.contentType);
            const written = bucket.objects.get(key);
            response.writeHead(200, { "content-type": "application/xml" });
            return response.end(
              `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"${written?.etag ?? ""}"</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyObjectResult>`,
            );
          }
          const contentType = request.headers["content-type"];
          bucket.write(key, new Uint8Array(data), "put", typeof contentType === "string" ? contentType : undefined);
          response.writeHead(200, { etag: `"${bucket.objects.get(key)?.etag ?? ""}"` });
          return response.end();
        }
        case "DELETE":
          bucket.remove(key);
          return response.writeHead(204).end();
        default:
          return answer(response, 405, "MethodNotAllowed");
      }
    })().catch((cause: unknown) => answer(response, 500, cause instanceof Error ? cause.name : "InternalError"));
  });
}
