import { request } from "node:http";
import { afterEach, describe, it, expect, vi } from "vitest";
import { binaryResult, type ContextInput } from "../context.ts";
import { silentLogger } from "../logger.ts";
import type { RunResult, Runner } from "../runner.ts";
import {
  BodyTooLarge,
  createBodyBudget,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_JSON_BODY_BYTES,
  bodyRefusal,
  buildResponse,
  clientIpResolver,
  forwardingWarner,
  createHttpServer,
  disposition,
  errorResponse,
  handleHttp,
  hasDotSegment,
  jsonBodyLimit,
  matchRoute,
  parseQuery,
  parseRequestBody,
  parseRoute,
  readRequestBody,
  responseForRun,
  routePattern,
  UnsupportedMediaType,
  type HttpRequestInput,
} from "./http.ts";
import { listen } from "./listen.ts";
import { boundaryCast } from "../cast.ts";

describe("http routes", () => {
  const routes = [
    parseRoute("GET /pages/:id", "readPage"),
    parseRoute("POST /pages", "createPage"),
    parseRoute("GET /", "home"),
  ];

  it("matches params", () => {
    const m = matchRoute(routes, "GET", "/pages/abc%20d");
    expect(m?.route.pipeline).toBe("readPage");
    expect(m?.params).toEqual({ id: "abc d" });
  });

  it("distinguishes methods and lengths", () => {
    expect(matchRoute(routes, "POST", "/pages")?.route.pipeline).toBe("createPage");
    expect(matchRoute(routes, "DELETE", "/pages")).toBeUndefined();
    expect(matchRoute(routes, "GET", "/pages/a/b")).toBeUndefined();
    expect(matchRoute(routes, "GET", "/")?.route.pipeline).toBe("home");
  });

  it("captures the rest of the path with a trailing wildcard", () => {
    const wild = [parseRoute("GET /site/*path", "resolve"), parseRoute("GET /site", "home")];
    expect(matchRoute(wild, "GET", "/site/en/about%20us")?.params).toEqual({ path: "en/about us" });
    expect(matchRoute(wild, "GET", "/site/")?.route.pipeline).toBe("home");
    expect(matchRoute(wild.slice(0, 1), "GET", "/site/")?.params).toEqual({ path: "" });
    expect(matchRoute(wild, "GET", "/other/x")).toBeUndefined();
    expect(() => parseRoute("GET /*path/more", "x")).toThrow(/wildcard must be the last segment/);
  });

  it("matches without the slashes at the end of the path", () => {
    expect(matchRoute(routes, "GET", "/pages/a///")?.params).toEqual({ id: "a" });
    expect(matchRoute(routes, "GET", "//")).toBeUndefined();
    expect(matchRoute([parseRoute("GET /site/*path", "resolve")], "GET", "/site//a//")?.params).toEqual({ path: "/a" });
  });

  it("reads a path with a long run of slashes inside in the time its length takes", () => {
    const started = process.cpuUsage();
    expect(matchRoute(routes, "GET", `/pages${"/".repeat(1 << 16)}b`)).toBeUndefined();
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1000).toBeLessThan(500);
  });

  it("prefers the more specific route regardless of registration order", () => {
    const param = parseRoute("GET /media/:id", "getMedia");
    const literal = parseRoute("GET /media/folders", "listFolders");
    const wild = parseRoute("GET /media/*rest", "catchAll");
    for (const order of [
      [param, literal, wild],
      [wild, param, literal],
    ]) {
      expect(matchRoute(order, "GET", "/media/folders")?.route.pipeline).toBe("listFolders");
      expect(matchRoute(order, "GET", "/media/abc")?.route.pipeline).toBe("getMedia");
      expect(matchRoute(order, "GET", "/media/a/b")?.route.pipeline).toBe("catchAll");
    }
  });

  it("sorts a route list by specificity once and keeps the order on every later call", () => {
    const param = parseRoute("GET /media/:id", "getMedia");
    const literal = parseRoute("GET /media/folders", "listFolders");
    const wild = parseRoute("GET /media/*rest", "catchAll");
    const routes = [wild, param, literal];
    const sort = vi.spyOn(Array.prototype, "sort");
    try {
      for (let i = 0; i < 3; i++) {
        expect(matchRoute(routes, "GET", "/media/folders")?.route.pipeline).toBe("listFolders");
        expect(matchRoute(routes, "GET", "/media/abc")?.route.pipeline).toBe("getMedia");
        expect(matchRoute(routes, "GET", "/media/a/b")?.route.pipeline).toBe("catchAll");
      }
      const other = [param, wild, literal];
      expect(matchRoute(other, "GET", "/media/folders")?.route.pipeline).toBe("listFolders");
      expect(matchRoute(other, "GET", "/media/abc")?.route.pipeline).toBe("getMedia");
      const sortsOfRoutes = sort.mock.contexts.filter((list) => Array.isArray(list) && list.includes(param));
      expect(sortsOfRoutes).toHaveLength(2);
      const growing = [wild, param];
      expect(matchRoute(growing, "GET", "/media/folders")?.route.pipeline).toBe("getMedia");
      growing.push(literal);
      expect(matchRoute(growing, "GET", "/media/folders")?.route.pipeline).toBe("listFolders");
      growing.pop();
      expect(matchRoute(growing, "GET", "/media/folders")?.route.pipeline).toBe("getMedia");
    } finally {
      sort.mockRestore();
    }
  });

  it("treats routes differing only in a param name as the same pattern", () => {
    expect(routePattern(parseRoute("GET /a/:id", "x"))).toBe(routePattern(parseRoute("GET /a/:key", "y")));
    expect(routePattern(parseRoute("GET /a/*rest", "x"))).toBe("GET /a/*");
    expect(routePattern(parseRoute("POST /a/:id", "x"))).not.toBe(routePattern(parseRoute("GET /a/:id", "y")));
  });

  it("a malformed percent-escape does not match instead of throwing", () => {
    expect(matchRoute(routes, "GET", "/pages/%zz")).toBeUndefined();
    expect(matchRoute([parseRoute("GET /site/*path", "resolve")], "GET", "/site/%zz")).toBeUndefined();
  });

  it("an encoded separator in the wildcard tail does not match", () => {
    const wild = [parseRoute("GET /site/*path", "resolve")];
    expect(matchRoute(wild, "GET", "/site/a%2Fb")).toBeUndefined();
    expect(matchRoute(wild, "GET", "/site/a/b")?.params).toEqual({ path: "a/b" });
  });

  it("a wildcard tail whose decoded segment holds a backslash or NUL does not match", () => {
    const wild = [parseRoute("GET /site/*path", "resolve")];
    expect(matchRoute(wild, "GET", "/site/a/..%5Cb")).toBeUndefined();
    expect(matchRoute(wild, "GET", "/site/a%5cb")).toBeUndefined();
    expect(matchRoute(wild, "GET", "/site/a%00b")).toBeUndefined();
    expect(matchRoute(wild, "GET", "/site/a/b")?.params).toEqual({ path: "a/b" });
  });

  it("a param whose decoded value holds a separator does not match", () => {
    const media = [parseRoute("GET /media/:id/file", "readFile")];
    expect(matchRoute(media, "GET", "/media/a%2Fb/file")).toBeUndefined();
    expect(matchRoute(media, "GET", "/media/a%2fb/file")).toBeUndefined();
    expect(matchRoute(media, "GET", "/media/abc/file")?.params).toEqual({ id: "abc" });
  });

  it("a param whose decoded value holds a backslash or NUL, or is a dot segment, does not match", () => {
    const media = [parseRoute("GET /media/:id/file", "readFile")];
    for (const path of [
      "/media/a%5Cb/file",
      "/media/a%5cb/file",
      "/media/a%00b/file",
      "/media/%2e/file",
      "/media/%2e%2e/file",
      "/media/../file",
    ]) {
      expect(matchRoute(media, "GET", path), path).toBeUndefined();
    }
    expect(matchRoute(media, "GET", "/media/a.b/file")?.params).toEqual({ id: "a.b" });
    expect(matchRoute(media, "GET", "/media/.../file")?.params).toEqual({ id: "..." });
  });

  it("recognizes literal and encoded dot segments, not dots inside a segment or in the query", () => {
    for (const path of ["/a/../b", "/a/%2e%2e/b", "/a/.%2E/b", "/./a", "/a/.", "/a\\..\\b", "/a/%2E"])
      expect(hasDotSegment(path), path).toBe(true);
    for (const path of ["/a/b", "/.well-known/x", "/a/...", "/a/b.c", "/a?x=/../b", "/a#/../b", "/"])
      expect(hasDotSegment(path), path).toBe(false);
  });

  it("rejects malformed triggers", () => {
    expect(() => parseRoute("GET pages", "x")).toThrow('invalid http trigger "GET pages": expected "<METHOD> /<path>"');
    expect(() => parseRoute("GET //pages", "x")).toThrow(/empty path segment/);
  });

  it("serves only known-safe types inline, everything else as attachment", () => {
    expect(disposition("image/png", "a.png")).toBe('inline; filename="a.png"');
    expect(disposition("image/svg+xml", "a.svg")).toBe('attachment; filename="a.svg"');
    expect(disposition("text/html; charset=utf-8", "a.html")).toBe('attachment; filename="a.html"');
    expect(disposition("application/pdf", undefined)).toBe("attachment");
  });

  it("keeps a non-ASCII filename readable per RFC 6266", () => {
    expect(disposition("application/pdf", "mein bericht.pdf")).toBe('attachment; filename="mein bericht.pdf"');
    expect(disposition("application/pdf", 'a"b.pdf')).toBe('attachment; filename="a\\"b.pdf"');
    expect(disposition("application/pdf", "Bärenbericht.pdf")).toBe(
      "attachment; filename=\"B_renbericht.pdf\"; filename*=UTF-8''B%C3%A4renbericht.pdf",
    );
  });

  it("a binary result's own cache-control wins, but not the other mandatory headers", () => {
    const body = {
      ...binaryResult(new Uint8Array([1]), "image/png", "a.png"),
      headers: {
        "Cache-Control": "public, max-age=31536000",
        "x-content-type-options": "",
        "x-content-provenance": "human",
      },
    };
    const { headers } = buildResponse(200, body, { runId: "run-1" });
    expect(headers["cache-control"]).toBe("public, max-age=31536000");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-kestrel-run-id"]).toBe("run-1");
    expect(headers["x-content-provenance"]).toBe("human");
  });

  it("defaults a binary result with no cache-control of its own to no-store", () => {
    const body = binaryResult(new Uint8Array([1]), "image/png", "a.png");
    const { headers } = buildResponse(200, body);
    expect(headers["cache-control"]).toBe("no-store");
  });

  it("keeps no-store when a binary result sets an empty or blank cache-control", () => {
    for (const value of ["", "   "]) {
      const body = { ...binaryResult(new Uint8Array([1]), "image/png", "a.png"), headers: { "cache-control": value } };
      expect(buildResponse(200, body).headers["cache-control"]).toBe("no-store");
    }
  });

  it("also serves configured extra content types inline", () => {
    expect(disposition("image/svg+xml", "a.svg", ["image/svg+xml"])).toBe('inline; filename="a.svg"');
    expect(disposition("image/svg+xml", "a.svg", [])).toBe('attachment; filename="a.svg"');
    expect(disposition("image/svg+xml; charset=utf-8", "a.svg", ["image/svg+xml"])).toBe('inline; filename="a.svg"');
  });

  it("groups repeated query keys into arrays, keeps single values as strings", () => {
    expect(parseQuery(new URLSearchParams("tag=a&tag=b"))).toEqual({ tag: ["a", "b"] });
    expect(parseQuery(new URLSearchParams("tag=a"))).toEqual({ tag: "a" });
    expect(parseQuery(new URLSearchParams("a=1&b=2"))).toEqual({ a: "1", b: "2" });
  });
});

describe("http request bodies", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("parses a JSON body only when it is declared as JSON", async () => {
    expect((await parseRequestBody("application/json", bytes('{"a":1}'))).payload).toEqual({ a: 1 });
    expect((await parseRequestBody("application/json; charset=utf-8", bytes('{"a":1}'))).payload).toEqual({ a: 1 });
    expect((await parseRequestBody("Application/JSON", bytes('{"a":1}'))).payload).toEqual({ a: 1 });
    expect((await parseRequestBody("application/merge-patch+json", bytes('{"a":1}'))).payload).toEqual({ a: 1 });
  });

  it("refuses a non-empty body of any other type as unsupported", async () => {
    for (const type of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", ""]) {
      await expect(parseRequestBody(type, bytes('{"a":1}'))).rejects.toBeInstanceOf(UnsupportedMediaType);
    }
  });

  it("accepts an empty body whatever its declared type", async () => {
    expect((await parseRequestBody("text/plain", bytes(""))).payload).toEqual({});
    expect((await parseRequestBody("", bytes(""))).payload).toEqual({});
  });

  it("answers 415 with the UNSUPPORTED code for an edge error of that status", () => {
    expect(errorResponse(415, "unsupported").status).toBe(415);
    expect(JSON.parse(String(errorResponse(415, "unsupported").body))).toMatchObject({
      code: "UNSUPPORTED",
      retryable: false,
    });
  });
});

describe("http response headers from a run", () => {
  it("adds the headers a run carries, without overriding the mandatory ones", () => {
    const res = responseForRun({
      runId: "run-1",
      status: 200,
      result: { ok: true },
      headers: { "set-cookie": "a=b; HttpOnly", "cache-control": "public", "x-content-type-options": "none" },
    });
    expect(res.headers["set-cookie"]).toBe("a=b; HttpOnly");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("adds them to an error response as well", () => {
    const res = responseForRun({
      runId: "run-2",
      status: 401,
      error: "no",
      code: "UNAUTHENTICATED",
      retryable: false,
      headers: { "set-cookie": "a=; Max-Age=0" },
    });
    expect(res.headers["set-cookie"]).toBe("a=; Max-Age=0");
  });

  it("carries the further cookies of a run next to its headers", () => {
    const res = responseForRun({
      runId: "run-3",
      status: 200,
      result: { ok: true },
      headers: { "set-cookie": "a=b; HttpOnly" },
      cookies: ["c=d; HttpOnly"],
    });
    expect(res.headers["set-cookie"]).toBe("a=b; HttpOnly");
    expect(res.cookies).toEqual(["c=d; HttpOnly"]);
  });
});

describe("an answer with more lists and objects inside each other than JSON can be written with", () => {
  const outOfStack = {
    toJSON: () => {
      throw new RangeError("Maximum call stack size exceeded");
    },
  };
  const nested = (levels: number): unknown => {
    let value: unknown = outOfStack;
    for (let level = 0; level < levels; level += 1) value = [value];
    return value;
  };
  const deep = nested(1000);
  const answer = (result: unknown): Record<string, unknown> => {
    const response = responseForRun({
      runId: "run-5",
      requestId: "request-5",
      status: 200,
      result,
      headers: { "set-cookie": "a=b" },
    });
    expect(response.status).toBe(500);
    expect(response.headers).toMatchObject({
      "x-kestrel-run-id": "run-5",
      "x-request-id": "request-5",
      "cache-control": "no-store",
    });
    return boundaryCast<Record<string, unknown>>(JSON.parse(String(response.body)), "json");
  };

  it("names the field, the entry, the cause and the fix", () => {
    const cause = "the answer cannot be written as JSON, because too many lists and objects stand inside each other";
    expect(answer({ id: "p1", title: "x", tags: [["a"]], seo: deep })).toEqual({
      error: `${cause} in its field "seo" of the entry p1; save the entry with another value there`,
      code: "INTERNAL",
      retryable: false,
      runId: "run-5",
      details: { reason: "answer-too-deep", field: "seo", id: "p1" },
    });
    expect(
      answer({
        items: [
          { id: "p1", tags: ["a"] },
          { id: "p2", seo: deep },
        ],
        total: 2,
      }),
    ).toMatchObject({ details: { reason: "answer-too-deep", field: "seo", id: "p2" } });
    expect(answer({ name: "x", footer: deep })).toMatchObject({
      error: `${cause} in its field "footer"; save the entry with another value there`,
      details: { reason: "answer-too-deep", field: "footer" },
    });
  });

  it("passes on a RangeError that has another cause", () => {
    const shared = Array.from({ length: 40 }).reduce<unknown>((inner) => [inner, inner], []);
    for (const result of [
      { id: "p1", seo: outOfStack },
      { id: "p1", seo: nested(500) },
      [shared, outOfStack].reverse(),
    ]) {
      expect(() => responseForRun({ runId: "run-6", status: 200, result })).toThrow("Maximum call stack size exceeded");
    }
  });

  it("passes it on for an answer that stands inside itself, however many objects lie on the way", () => {
    const rows = Array.from({ length: 20_000 }, (_, id): Record<string, unknown> => ({
      id: String(id),
      first: outOfStack,
    }));
    rows.forEach((row, index) =>
      Object.assign(row, { next: rows[(index + 1) % rows.length], previous: rows.at(index - 1) }),
    );
    expect(() => responseForRun({ runId: "run-7", status: 200, result: { items: rows, total: rows.length } })).toThrow(
      "Maximum call stack size exceeded",
    );
  });
});

describe("conditional answers to If-None-Match", () => {
  const file = (headers: Record<string, string>) => ({
    ...binaryResult(new TextEncoder().encode("<urlset/>"), "application/xml", "sitemap.xml"),
    headers,
  });
  const served = (extra: Partial<RunResult> = {}): RunResult => ({
    runId: "run-1",
    status: 200,
    result: file({ etag: '"abc"', "cache-control": "no-cache" }),
    ...extra,
  });
  const tagged = (etag: string): Partial<RunResult> => ({ result: file({ etag, "cache-control": "no-cache" }) });
  const answer = (ifNoneMatch: string | undefined, method = "GET", result: RunResult = served()) =>
    responseForRun(result, [], { method, ifNoneMatch });

  it("answers 304 without a body and keeps the ETag and the cache headers when the tag matches", () => {
    const res = answer('"abc"');
    expect(res.status).toBe(304);
    expect(res.body).toEqual("");
    expect(res.headers).toMatchObject({ etag: '"abc"', "cache-control": "no-cache", "x-kestrel-run-id": "run-1" });
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers["content-type"]).toBeUndefined();
  });

  it("compares weakly: a weak tag matches its strong twin and the other way round", () => {
    expect(answer('W/"abc"').status).toBe(304);
    expect(answer('"abc"', "GET", served(tagged('W/"abc"'))).status).toBe(304);
  });

  it("matches any tag of a list, a list entry that contains a comma, and *", () => {
    expect(answer('"x", "abc" , "y"').status).toBe(304);
    expect(answer('"a,b", W/"abc"').status).toBe(304);
    expect(answer("*").status).toBe(304);
  });

  it("answers 304 to HEAD as well", () => {
    expect(answer('"abc"', "HEAD").status).toBe(304);
  });

  it("answers the full 200 for a tag that differs, a malformed header and a missing header", () => {
    for (const header of ['"abd"', "abc", "W/abc", '"ab"', undefined]) {
      const res = answer(header);
      expect(res.status).toBe(200);
      expect(res.headers.etag).toBe('"abc"');
      expect(res.body).toEqual(new TextEncoder().encode("<urlset/>"));
    }
  });

  it("answers 200 when the response has no ETag", () => {
    expect(answer('"abc"', "GET", served({ result: file({ "cache-control": "no-cache" }) })).status).toBe(200);
    expect(answer("*", "GET", served({ result: file({}) })).status).toBe(200);
  });

  it("leaves other methods and other statuses alone", () => {
    expect(answer('"abc"', "POST").status).toBe(200);
    expect(answer('"abc"', "GET", served({ status: 201 })).status).toBe(201);
    const failed = answer('"abc"', "GET", {
      runId: "run-2",
      status: 404,
      error: "no",
      code: "NOT_FOUND",
      retryable: false,
      headers: { etag: '"abc"' },
    });
    expect(failed.status).toBe(404);
  });

  it("keeps the cookies of the run on a 304", () => {
    expect(answer('"abc"', "GET", served({ cookies: ["a=1; HttpOnly"] })).cookies).toEqual(["a=1; HttpOnly"]);
  });

  it("does not change the answer when no request is given", () => {
    expect(responseForRun(served()).status).toBe(200);
  });
});

describe("http server and If-None-Match", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });
  const file: Runner = async () => ({
    runId: "run-1",
    status: 200,
    result: {
      ...binaryResult(new TextEncoder().encode("User-agent: *"), "text/plain", "robots.txt"),
      headers: { etag: '"r1"', "cache-control": "no-cache" },
    },
  });

  async function serve(run: Runner): Promise<string> {
    const server = createHttpServer(
      [parseRoute("GET /robots.txt", "robots"), parseRoute("HEAD /robots.txt", "robots")],
      run,
      silentLogger,
    );
    const address = await listen(server, 0, "127.0.0.1");
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return `http://127.0.0.1:${address.port}`;
  }

  it("answers a matching GET with an empty 304 and a mismatching or plain GET with the file", async () => {
    const base = await serve(file);
    const matched = await fetch(`${base}/robots.txt`, { headers: { "if-none-match": '"r1"' } });
    expect(matched.status).toBe(304);
    expect(await matched.text()).toBe("");
    expect(matched.headers.get("etag")).toBe('"r1"');
    expect(matched.headers.get("cache-control")).toBe("no-cache");
    const other = await fetch(`${base}/robots.txt`, { headers: { "if-none-match": '"r0"' } });
    expect(other.status).toBe(200);
    expect(await other.text()).toBe("User-agent: *");
    expect(other.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect((await fetch(`${base}/robots.txt`)).status).toBe(200);
  });

  it("answers HEAD with 304 for a matching tag and with 200 and no body otherwise", async () => {
    const base = await serve(file);
    expect((await fetch(`${base}/robots.txt`, { method: "HEAD", headers: { "if-none-match": 'W/"r1"' } })).status).toBe(
      304,
    );
    const plain = await fetch(`${base}/robots.txt`, { method: "HEAD" });
    expect(plain.status).toBe(200);
    expect(plain.headers.get("etag")).toBe('"r1"');
    expect(await plain.text()).toBe("");
  });

  it("does not answer 304 for a response without an ETag", async () => {
    const base = await serve(async () => ({ runId: "run-1", status: 200, result: { ok: true } }));
    expect((await fetch(`${base}/robots.txt`, { headers: { "if-none-match": "*" } })).status).toBe(200);
  });
});

describe("http error format", () => {
  const failed: RunResult = {
    runId: "run-1",
    status: 400,
    error: "pages: slug must be unique",
    code: "VALIDATION",
    retryable: false,
    step: "content.create",
    details: { fields: [{ field: "slug", message: "must be unique" }] },
  };

  it("puts code, retryable, step and details next to error and runId", () => {
    const res = responseForRun(failed);
    expect(JSON.parse(String(res.body))).toEqual({
      error: "pages: slug must be unique",
      code: "VALIDATION",
      retryable: false,
      runId: "run-1",
      step: "content.create",
      details: { fields: [{ field: "slug", message: "must be unique" }] },
    });
  });

  it("omits step and details when the run carries none", () => {
    expect(
      JSON.parse(
        String(
          responseForRun({ runId: "run-2", status: 404, error: "not found", code: "NOT_FOUND", retryable: false }).body,
        ),
      ),
    ).toEqual({ error: "not found", code: "NOT_FOUND", retryable: false, runId: "run-2" });
  });

  it("echoes the request id on both a run response and an edge error", () => {
    expect(responseForRun({ ...failed, requestId: "req-1" }).headers["x-request-id"]).toBe("req-1");
    const edge = errorResponse(404, "no route", "req-2");
    expect(edge.headers["x-request-id"]).toBe("req-2");
    expect(edge.headers["x-kestrel-run-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(errorResponse(404, "no route").headers["x-request-id"]).toBeUndefined();
  });

  it("assigns errorResponse a fixed code by status and retryable: false", () => {
    expect(JSON.parse(String(errorResponse(400, "bad body").body))).toMatchObject({
      code: "VALIDATION",
      retryable: false,
    });
    expect(JSON.parse(String(errorResponse(404, "no route").body))).toMatchObject({
      code: "NOT_FOUND",
      retryable: false,
    });
    expect(JSON.parse(String(errorResponse(413, "too big").body))).toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      retryable: false,
    });
    expect(JSON.parse(String(errorResponse(500, "internal error").body))).toMatchObject({
      code: "INTERNAL",
      retryable: false,
    });
    expect(JSON.parse(String(errorResponse(408, "request timeout").body))).toMatchObject({
      code: "TRANSIENT",
      retryable: true,
    });
  });

  it("answers errorResponse with status 503 as retryable, with Retry-After and the details it is given", () => {
    const response = errorResponse(503, "busy", "req-1", { reason: "body-budget", retryAfterSeconds: 5 });
    expect(JSON.parse(String(response.body))).toEqual({
      error: "busy",
      code: "TRANSIENT",
      retryable: true,
      runId: response.headers["x-kestrel-run-id"],
      details: { reason: "body-budget", retryAfterSeconds: 5 },
    });
    expect([response.headers["retry-after"], response.headers["x-request-id"]]).toEqual(["5", "req-1"]);
    expect(errorResponse(503, "busy").headers["retry-after"]).toBe("1");
  });

  it("sets Retry-After on a retryable 429 or 503, using details.retryAfterSeconds", () => {
    const rateLimited: RunResult = {
      runId: "run-3",
      status: 429,
      error: "too many requests",
      code: "RATE_LIMITED",
      retryable: true,
      details: { retryAfterSeconds: 30 },
    };
    expect(responseForRun(rateLimited).headers["retry-after"]).toBe("30");
    const transient: RunResult = {
      runId: "run-4",
      status: 503,
      error: "database is busy",
      code: "TRANSIENT",
      retryable: true,
    };
    expect(responseForRun(transient).headers["retry-after"]).toBe("1");
  });

  it("falls back to the default Retry-After when details.retryAfterSeconds is not a positive integer", () => {
    const zero: RunResult = {
      runId: "run-5",
      status: 503,
      error: "busy",
      code: "TRANSIENT",
      retryable: true,
      details: { retryAfterSeconds: 0 },
    };
    expect(responseForRun(zero).headers["retry-after"]).toBe("1");
    const fractional: RunResult = {
      runId: "run-6",
      status: 503,
      error: "busy",
      code: "TRANSIENT",
      retryable: true,
      details: { retryAfterSeconds: 2.5 },
    };
    expect(responseForRun(fractional).headers["retry-after"]).toBe("1");
  });

  it("answers a permanent failure of status 503 with its reason and retryable: false, without Retry-After", () => {
    const full: RunResult = {
      runId: "run-9",
      status: 503,
      error: "disk full",
      code: "TRANSIENT",
      retryable: false,
      details: { reason: "storage-full" },
    };
    const response = responseForRun(full);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "disk full",
      code: "TRANSIENT",
      retryable: false,
      runId: "run-9",
      details: { reason: "storage-full" },
    });
    expect(response.headers["retry-after"]).toBeUndefined();
  });

  it("omits Retry-After when not retryable, even on 429/503, and on any other status", () => {
    expect(
      responseForRun({ runId: "run-7", status: 429, error: "x", code: "RATE_LIMITED", retryable: false }).headers[
        "retry-after"
      ],
    ).toBeUndefined();
    expect(responseForRun(failed).headers["retry-after"]).toBeUndefined();
    const forbidden: RunResult = { runId: "run-8", status: 403, error: "no", code: "FORBIDDEN", retryable: true };
    expect(responseForRun(forbidden).headers["retry-after"]).toBeUndefined();
  });
});

describe("request body reading", () => {
  function source(chunks: number, size: number): { stream: AsyncIterable<Uint8Array>; pulled: () => number } {
    let pulled = 0;
    async function* generate() {
      for (let i = 0; i < chunks; i++) {
        pulled += size;
        yield new Uint8Array(size);
      }
    }
    return { stream: generate(), pulled: () => pulled };
  }

  it("stops pulling chunks once the body exceeds the limit", async () => {
    const body = source(1000, 1024);
    await expect(readRequestBody(body.stream, 10 * 1024)).rejects.toBeInstanceOf(BodyTooLarge);
    expect(body.pulled()).toBeLessThanOrEqual(10 * 1024 + 1024);
  });

  it("refuses a declared Content-Length over the limit before pulling anything", async () => {
    const body = source(1, 16);
    await expect(readRequestBody(body.stream, 10, "11")).rejects.toThrow(/body exceeds 10 bytes/);
    expect(body.pulled()).toBe(0);
  });

  it("returns a body of exactly the limit", async () => {
    const body = source(10, 1024);
    expect((await readRequestBody(body.stream, 10 * 1024, "10240")).byteLength).toBe(10 * 1024);
  });

  it("refuses a body that has not arrived within the timeout as a request timeout", async () => {
    async function* stalled() {
      yield new Uint8Array(4);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      yield new Uint8Array(4);
    }
    const started = performance.now();
    const err: unknown = await readRequestBody(stalled(), 1024, undefined, 50).catch((e: unknown) => e);
    expect(performance.now() - started).toBeLessThan(900);
    const refusal = bodyRefusal(err, { headers: { "content-length": "8" } });
    expect([refusal.response.status, refusal.reason, refusal.declaredBytes]).toEqual([
      408,
      "body not received: request timeout",
      8,
    ]);
    expect(JSON.parse(String(refusal.response.body))).toMatchObject({
      error: "request body not received within the server timeout",
      code: "TRANSIENT",
    });
  });

  it("reads a body that arrives within the timeout, and waits without one", async () => {
    async function* slow() {
      yield new Uint8Array(4);
      await new Promise((resolve) => setTimeout(resolve, 60));
      yield new Uint8Array(4);
    }
    expect((await readRequestBody(slow(), 1024, undefined, 1000)).byteLength).toBe(8);
    expect((await readRequestBody(slow(), 1024)).byteLength).toBe(8);
    expect((await readRequestBody([new Uint8Array(3)], 1024, undefined, 1000)).byteLength).toBe(3);
  });
});

describe("multipart parsing", () => {
  function multipart(files: number, fields: number): { contentType: string; body: Uint8Array } {
    const boundary = "test-boundary";
    let text = "";
    for (let i = 0; i < files; i++)
      text += `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="f${i}.txt"\r\ncontent-type: text/plain\r\n\r\nf${i}\r\n`;
    for (let i = 0; i < fields; i++)
      text += `--${boundary}\r\ncontent-disposition: form-data; name="field${i}"\r\n\r\nv${i}\r\n`;
    return {
      contentType: `multipart/form-data; boundary="${boundary}"`,
      body: new TextEncoder().encode(`${text}--${boundary}--\r\n`),
    };
  }

  it("takes 20 files and 100 fields by default and refuses one more of either", async () => {
    const within = multipart(20, 100);
    const parsed = await parseRequestBody(within.contentType, within.body);
    expect([parsed.files.length, Object.keys(parsed.payload).length]).toEqual([20, 100]);
    const files = multipart(21, 0);
    await expect(parseRequestBody(files.contentType, files.body)).rejects.toThrow(/more than 20 files/);
    const fields = multipart(0, 101);
    await expect(parseRequestBody(fields.contentType, fields.body)).rejects.toThrow(/more than 100 fields/);
  });

  function manyParts(boundary: string, parts: number): Uint8Array {
    const part = `--${boundary}\r\ncontent-disposition: form-data; name="f"; filename="f.txt"\r\n\r\n\r\n`;
    return new TextEncoder().encode(`${part.repeat(parts)}--${boundary}--\r\n`);
  }

  it("counts parts against the boundary the parser uses, whatever other parameters say", async () => {
    const body = manyParts("x", 20_000);
    for (const contentType of [
      'multipart/form-data; a="; boundary=q"; boundary=x',
      'multipart/form-data; foo="a;boundary=zzz"; boundary=x',
      "multipart/form-data; BOUNDARY=x",
      'multipart/form-data; boundary="x"',
    ]) {
      const started = performance.now();
      await expect(parseRequestBody(contentType, body), contentType).rejects.toThrow(/more than 20 files/);
      expect(performance.now() - started, contentType).toBeLessThan(50);
    }
  });

  it("refuses a Content-Type with a duplicate, malformed or missing boundary before reading any part", async () => {
    const body = manyParts("x", 20_000);
    for (const contentType of [
      "multipart/form-data; boundary=x, boundary=zzz",
      "multipart/form-data; boundary=zzz; boundary=x",
      "multipart/form-data; boundary=x; Boundary=x",
      'multipart/form-data; a="unterminated; boundary=x',
      "multipart/form-data; boundary*=x",
      "multipart/form-data",
      "multipart/form-data; boundary=",
    ]) {
      const started = performance.now();
      await expect(parseRequestBody(contentType, body), contentType).rejects.toThrow(/invalid multipart/);
      expect(performance.now() - started, contentType).toBeLessThan(50);
    }
  });

  it("refuses a body that never reaches its closing delimiter or holds no part", async () => {
    const contentType = "multipart/form-data; boundary=x";
    const open = new TextEncoder().encode('--x\r\ncontent-disposition: form-data; name="a"\r\n\r\nv\r\n');
    await expect(parseRequestBody(contentType, open)).rejects.toThrow(/invalid multipart/);
    await expect(parseRequestBody(contentType, new TextEncoder().encode("no delimiter at all"))).rejects.toThrow(
      /invalid multipart/,
    );
    const bareLf = new TextEncoder().encode('--x\ncontent-disposition: form-data; name="a"\n\nv\n--x--\n');
    await expect(parseRequestBody(contentType, bareLf)).rejects.toThrow(/invalid multipart/);
  });

  it("decodes fields, files, quoted names and UTF-8 filenames", async () => {
    const boundary = "----b";
    const text = [
      `--${boundary}\r\ncontent-disposition: form-data; name="note"\r\n\r\nhällo\r\nline two\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Übersicht %221%22.png"\r\nContent-Type: image/PNG\r\n\r\n\u0000\u0001\r\n`,
      `--${boundary}\r\ncontent-disposition: form-data; name="empty"; filename=""\r\n\r\n\r\n`,
      `--${boundary}--\r\nepilogue`,
    ].join("");
    const parsed = await parseRequestBody(
      `multipart/form-data; boundary=${boundary}`,
      new TextEncoder().encode(`preamble\r\n${text}`),
    );
    expect(parsed.payload).toEqual({ note: "hällo\r\nline two" });
    expect(parsed.files.map((f) => [f.field, f.filename, f.contentType, [...f.data]])).toEqual([
      ["file", 'Übersicht "1".png', "image/png", [0, 1]],
      ["empty", "", "application/octet-stream", []],
    ]);
  });

  it("refuses a body of many empty parts without decoding them", async () => {
    const many = multipart(0, 50_000);
    const started = performance.now();
    await expect(
      parseRequestBody(many.contentType, many.body, { maxParts: 10, maxFiles: 10, maxFields: 10 }),
    ).rejects.toBeInstanceOf(BodyTooLarge);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("client address behind proxies", () => {
  const request = (remoteAddress: string | undefined, headers: Record<string, string> = {}) => ({
    headers,
    socket: { remoteAddress },
  });

  it("ignores forwarding headers from a peer outside trustedProxies and uses the peer address", () => {
    const resolve = clientIpResolver({ trustedHeader: "X-Real-IP", trustedProxies: ["10.0.0.1"] });
    expect(resolve(request("203.0.113.5", { "x-real-ip": "10.9.9.9" }))).toEqual({
      ip: "203.0.113.5",
      missingHeader: false,
      forwardingIgnored: true,
    });
    expect(resolve(request("203.0.113.5"))).toEqual({ ip: "203.0.113.5", missingHeader: false });
    const chain = clientIpResolver({ trustProxy: true, trustedProxies: ["10.0.0.1"] });
    expect(chain(request("203.0.113.5", { "x-forwarded-for": "10.9.9.9" }))).toEqual({
      ip: "203.0.113.5",
      missingHeader: false,
      forwardingIgnored: true,
    });
  });

  it("marks a forwarding header the unconfigured policy does not read, without calling it ignored by an untrusted peer", () => {
    const unconfigured = clientIpResolver({ trustedProxies: ["10.0.0.1"] });
    expect(unconfigured(request("203.0.113.5", { "x-forwarded-for": "10.9.9.9" }))).toEqual({
      ip: "203.0.113.5",
      missingHeader: false,
      forwardingUnconfigured: true,
    });
    expect(unconfigured(request("10.0.0.1", { "x-forwarded-for": "10.9.9.9" }))).toEqual({
      ip: "10.0.0.1",
      missingHeader: false,
      forwardingUnconfigured: true,
    });
    expect(unconfigured(request("127.0.0.1", { "x-forwarded-for": "10.9.9.9, 10.9.9.8" })).ip).toBe("127.0.0.1");
    expect(unconfigured(request("203.0.113.5"))).toEqual({ ip: "203.0.113.5", missingHeader: false });
    expect(unconfigured(request("203.0.113.5", { "x-real-ip": "10.9.9.9" }))).toEqual({
      ip: "203.0.113.5",
      missingHeader: false,
    });
    expect(clientIpResolver()(request(undefined, { "x-forwarded-for": "10.9.9.9" }))).toEqual({
      missingHeader: false,
      forwardingUnconfigured: true,
    });
    expect(clientIpResolver({ trustProxy: false })(request("203.0.113.5"))).toEqual({
      ip: "203.0.113.5",
      missingHeader: false,
    });
  });

  it("does not mark a configured policy as unconfigured", () => {
    const chain = clientIpResolver({ trustProxy: true });
    expect(chain(request("127.0.0.1", { "x-forwarded-for": "198.51.100.7" }))).toEqual({
      ip: "198.51.100.7",
      missingHeader: false,
    });
    const header = clientIpResolver({ trustedHeader: "X-Real-IP" });
    expect(header(request("192.0.2.1", { "x-forwarded-for": "198.51.100.7" }))).toEqual({
      ip: "192.0.2.1",
      missingHeader: false,
    });
  });

  it("names trustProxy and trustedHeader in the warning for an unconfigured policy and keeps the text without a client address", () => {
    const lines: string[] = [];
    const warn = forwardingWarner((line) => lines.push(line));
    const unconfigured = clientIpResolver()({
      headers: { "x-forwarded-for": "10.9.9.9" },
      socket: { remoteAddress: "203.0.113.5" },
    });
    warn("203.0.113.5", unconfigured);
    warn("203.0.113.6");
    warn("203.0.113.7", { ip: "203.0.113.7", missingHeader: false, forwardingIgnored: true });
    expect(lines).toEqual([
      "forwarding header from 203.0.113.5 ignored: no forwarding header is trusted; set trustProxy or trustedHeader if a proxy sits in front of the server",
      "forwarding header from 203.0.113.6 ignored: the peer is not in trustedProxies; list the proxy there if it is one",
      "forwarding header from 203.0.113.7 ignored: the peer is not in trustedProxies; list the proxy there if it is one",
    ]);
  });

  it("warns once per peer and interval about ignored forwarding headers, for a bounded number of peers", () => {
    const lines: string[] = [];
    let now = 0;
    const warn = forwardingWarner((line) => lines.push(line), { intervalMs: 1000, maxPeers: 2, now: () => now });
    warn("203.0.113.5");
    warn("203.0.113.5");
    warn("203.0.113.6");
    expect(lines).toEqual([expect.stringContaining("203.0.113.5"), expect.stringContaining("203.0.113.6")]);
    expect(lines[0]).toMatch(/not in trustedProxies/);
    now = 1500;
    warn("203.0.113.5");
    expect(lines).toHaveLength(3);
    warn("203.0.113.7");
    warn("203.0.113.8");
    expect(lines).toHaveLength(5);
  });

  it("reads the forwarding headers of a peer inside trustedProxies", () => {
    const resolve = clientIpResolver({ trustedHeader: "X-Real-IP", trustedProxies: ["10.0.0.0/8"] });
    expect(resolve(request("10.0.0.1", { "x-real-ip": "198.51.100.7" }))).toEqual({
      ip: "198.51.100.7",
      missingHeader: false,
    });
    expect(resolve(request("::ffff:10.0.0.1", { "x-real-ip": "198.51.100.7" })).ip).toBe("198.51.100.7");
    const chain = clientIpResolver({ trustProxy: true, trustedProxies: ["10.0.0.0/8"] });
    expect(chain(request("10.0.0.1", { "x-forwarded-for": "203.0.113.9, 198.51.100.7" })).ip).toBe("198.51.100.7");
  });

  it("trusts loopback peers by default and treats a peer without an address as loopback", () => {
    const resolve = clientIpResolver({ trustedHeader: "X-Real-IP" });
    expect(resolve(request("127.0.0.1", { "x-real-ip": "198.51.100.7" })).ip).toBe("198.51.100.7");
    expect(resolve(request("::1", { "x-real-ip": "198.51.100.7" })).ip).toBe("198.51.100.7");
    expect(resolve(request(undefined, { "x-real-ip": "198.51.100.7" })).ip).toBe("198.51.100.7");
    expect(resolve(request("192.0.2.1", { "x-real-ip": "198.51.100.7" })).ip).toBe("192.0.2.1");
    expect(
      clientIpResolver({ trustedHeader: "X-Real-IP", trustedProxies: [] })(
        request(undefined, { "x-real-ip": "198.51.100.7" }),
      ),
    ).toEqual({ missingHeader: false, forwardingIgnored: true });
  });

  it("takes the value the trusted peer appended last when the trusted header carries several", () => {
    const resolve = clientIpResolver({ trustedHeader: "X-Forwarded-For" });
    expect(resolve(request("127.0.0.1", { "x-forwarded-for": "10.9.9.9, 203.0.113.77" })).ip).toBe("203.0.113.77");
  });

  it("flags a trusted peer that sent no trusted header", () => {
    const resolve = clientIpResolver({ trustedHeader: "X-Real-IP" });
    expect(resolve(request("127.0.0.1"))).toEqual({ missingHeader: true });
    expect(resolve(request("192.0.2.1"))).toEqual({ ip: "192.0.2.1", missingHeader: false });
  });

  it("rejects a trustedProxies entry that is neither an address nor a CIDR range", () => {
    expect(() => clientIpResolver({ trustedProxies: ["proxy.example.org"] })).toThrow(
      /invalid entry "proxy.example.org"/,
    );
  });
});

describe("http server", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(run: Runner, options: Parameters<typeof createHttpServer>[3] = {}): Promise<string> {
    const server = createHttpServer([parseRoute("GET /echo", "echo")], run, silentLogger, options);
    const address = await listen(server, 0, "127.0.0.1");
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return `http://127.0.0.1:${address.port}`;
  }

  const ok: Runner = async () => ({ runId: "run-1", status: 200, result: { ok: true } });

  it("warns once per peer about a forwarding header an unconfigured server does not read, and not about one it reads", async () => {
    const warnings: string[] = [];
    const logger = {
      ...silentLogger,
      warn: (message: string) => {
        warnings.push(message);
      },
    };
    async function request(
      options: Parameters<typeof createHttpServer>[3],
      headers: Record<string, string>,
    ): Promise<void> {
      const server = createHttpServer([parseRoute("GET /echo", "echo")], ok, logger, options);
      const address = await listen(server, 0, "127.0.0.1");
      try {
        for (let i = 0; i < 2; i++) await fetch(`http://127.0.0.1:${address.port}/echo`, { headers });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    await request({}, {});
    expect(warnings).toEqual([]);
    await request({}, { "x-forwarded-for": "198.51.100.7" });
    expect(warnings).toEqual([
      expect.stringMatching(
        /^forwarding header from .+ ignored: no forwarding header is trusted; set trustProxy or trustedHeader/,
      ),
    ]);
    warnings.length = 0;
    await request({ trustProxy: true }, { "x-forwarded-for": "198.51.100.7" });
    expect(warnings).toEqual([]);
  });

  it("sends every cookie of a run as its own set-cookie header", async () => {
    const withCookies: Runner = async () => ({
      runId: "run-1",
      status: 200,
      result: { ok: true },
      headers: { "set-cookie": "a=1; HttpOnly" },
      cookies: ["b=2; HttpOnly", "c=3; HttpOnly"],
    });
    const base = await serve(withCookies);
    const res = await fetch(`${base}/echo`);
    expect(res.headers.getSetCookie()).toEqual(["a=1; HttpOnly", "b=2; HttpOnly", "c=3; HttpOnly"]);
  });

  it("sends a run's only cookie when its headers carry no set-cookie", async () => {
    const cookieOnly: Runner = async () => ({
      runId: "run-1",
      status: 200,
      result: { ok: true },
      cookies: ["b=2; HttpOnly"],
    });
    const base = await serve(cookieOnly);
    expect((await fetch(`${base}/echo`)).headers.getSetCookie()).toEqual(["b=2; HttpOnly"]);
  });

  it("closes the server to addresses outside http.allow, trusting X-Forwarded-For only with trustProxy", async () => {
    let base = await serve(ok, { allow: ["127.0.0.1"] });
    expect((await fetch(`${base}/echo`)).status).toBe(200);
    expect((await fetch(`${base}/health`)).status).toBe(200);
    await close?.();

    base = await serve(ok, { allow: ["203.0.113.0/24"] });
    const denied = await fetch(`${base}/echo`, {
      headers: { "x-forwarded-for": "203.0.113.9", "x-request-id": "req-7" },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: "forbidden",
      code: "FORBIDDEN",
      retryable: false,
      runId: expect.any(String) as unknown,
    });
    expect(denied.headers.get("x-request-id")).toBe("req-7");
    expect((await fetch(`${base}/health`)).status).toBe(403);
    await close?.();

    base = await serve(ok, { allow: ["203.0.113.0/24"], trustProxy: true });
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.9" } })).status).toBe(
      200,
    );
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "203.0.113.9, 198.51.100.1" } })).status).toBe(
      403,
    );
    expect((await fetch(`${base}/echo`)).status).toBe(403);
    await close?.();

    base = await serve(ok, { allow: ["203.0.113.0/24"], trustProxy: true, proxyHops: 2 });
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } })).status).toBe(200);
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(403);
    await close?.();

    base = await serve(ok, { allow: ["203.0.113.0/24"], trustedHeader: "Trusted-Client-IP", trustProxy: true });
    expect((await fetch(`${base}/echo`, { headers: { "trusted-client-ip": "203.0.113.9" } })).status).toBe(200);
    expect(
      (
        await fetch(`${base}/echo`, {
          headers: { "trusted-client-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" },
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(403);
    await close?.();

    base = await serve(ok, { allow: ["::ffff:127.0.0.1"], corsOrigin: "https://example.org" });
    expect((await fetch(`${base}/echo`, { method: "OPTIONS" })).status).toBe(204);
    expect(() => createHttpServer([], ok, silentLogger, { allow: ["example.org"] })).toThrow(
      /invalid entry "example.org"/,
    );
  });

  it("decides http.allow on the peer address when the peer is not a trusted proxy", async () => {
    let base = await serve(ok, { allow: ["10.0.0.0/8"], trustedHeader: "X-Real-IP", trustedProxies: ["192.0.2.1"] });
    expect((await fetch(`${base}/echo`, { headers: { "x-real-ip": "10.9.9.9" } })).status).toBe(403);
    await close?.();
    base = await serve(ok, { allow: ["10.0.0.0/8"], trustProxy: true, trustedProxies: ["192.0.2.1"] });
    expect((await fetch(`${base}/echo`, { headers: { "x-forwarded-for": "10.9.9.9" } })).status).toBe(403);
    await close?.();
    base = await serve(ok, { allow: ["10.0.0.0/8"], trustedHeader: "X-Real-IP" });
    expect((await fetch(`${base}/echo`, { headers: { "x-real-ip": "10.9.9.9" } })).status).toBe(200);
  });

  it("refuses a request from a trusted proxy without the trusted header, with or without http.allow", async () => {
    let seen = 0;
    const counting: Runner = async () => {
      seen += 1;
      return { runId: "run-1", status: 200, result: { ok: true } };
    };
    let base = await serve(counting, { trustedHeader: "X-Real-IP" });
    const refused = await fetch(`${base}/echo`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "forbidden", code: "FORBIDDEN" });
    expect((await fetch(`${base}/echo`, { headers: { "x-real-ip": "198.51.100.7" } })).status).toBe(200);
    expect(seen).toBe(1);
    await close?.();
    base = await serve(counting, { trustedHeader: "X-Real-IP", allow: ["0.0.0.0/0"] });
    expect((await fetch(`${base}/echo`)).status).toBe(403);
    await close?.();
    base = await serve(counting, { trustedHeader: "X-Real-IP", trustedProxies: ["192.0.2.1"] });
    expect((await fetch(`${base}/echo`)).status).toBe(200);
  });

  it("answers 400 to a request target with a dot segment", async () => {
    const base = await serve(ok);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/`, { path: "/x/%2e%2e/echo" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(400);
    expect((await fetch(`${base}/echo`)).status).toBe(200);
  });

  it("answers 400 to a health request whose target has a dot segment", async () => {
    const base = await serve(ok);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/`, { path: "/./health" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(400);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("logs a warning when a peer outside trustedProxies sends forwarding headers", async () => {
    const warnings: string[] = [];
    const logger = {
      ...silentLogger,
      warn: (message: string) => {
        warnings.push(message);
      },
    };
    const server = createHttpServer([parseRoute("GET /echo", "echo")], ok, logger, {
      trustedHeader: "X-Real-IP",
      trustedProxies: ["192.0.2.1"],
    });
    const address = await listen(server, 0, "127.0.0.1");
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    const base = `http://127.0.0.1:${address.port}`;
    await fetch(`${base}/echo`);
    expect(warnings).toEqual([]);
    await fetch(`${base}/echo`, { headers: { "x-real-ip": "10.9.9.9" } });
    await fetch(`${base}/echo`, { headers: { "x-real-ip": "10.9.9.8" } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("127.0.0.1");
  });

  it("answers the health path to a probe without the trusted header, judging it by its peer address", async () => {
    let base = await serve(ok, { trustedHeader: "X-Real-IP" });
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, restartRequired: false });
    expect((await fetch(`${base}/echo`)).status).toBe(403);
    expect((await fetch(`${base}/health`, { method: "POST" })).status).toBe(403);
    await close?.();
    base = await serve(ok, { trustedHeader: "X-Real-IP", allow: ["127.0.0.1"] });
    expect((await fetch(`${base}/health`)).status).toBe(200);
    await close?.();
    base = await serve(ok, { trustedHeader: "X-Real-IP", allow: ["10.0.0.0/8"] });
    expect((await fetch(`${base}/health`)).status).toBe(403);
  });

  it("judges a health probe from a trusted proxy without X-Forwarded-For by its peer address under trustProxy", async () => {
    let base = await serve(ok, { trustProxy: true, allow: ["127.0.0.1"] });
    const probe = await fetch(`${base}/health`);
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ ok: true, restartRequired: false });
    expect((await fetch(`${base}/echo`)).status).toBe(403);
    expect((await fetch(`${base}/health`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${base}/health`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(403);
    await close?.();
    base = await serve(ok, { trustProxy: true, proxyHops: 2, allow: ["127.0.0.1"] });
    expect((await fetch(`${base}/health`, { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
    await close?.();
    base = await serve(ok, { trustProxy: true, allow: ["10.0.0.0/8"] });
    expect((await fetch(`${base}/health`)).status).toBe(403);
  });

  it("answers 415 to a POST whose body is not JSON, before running the pipeline", async () => {
    let ran = false;
    const server = createHttpServer(
      [parseRoute("POST /echo", "echo")],
      async () => {
        ran = true;
        return { runId: "run-1", status: 200, result: {} };
      },
      silentLogger,
    );
    const address = await listen(server, 0, "127.0.0.1");
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    const base = `http://127.0.0.1:${address.port}`;
    const plain = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: '{"a":1}',
    });
    expect(plain.status).toBe(415);
    expect(ran).toBe(false);
    const json = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
    expect(json.status).toBe(200);
  });

  it("applies the configured server timeouts", async () => {
    const server = createHttpServer([], ok, silentLogger, {
      timeouts: { requestMs: 1234, headersMs: 567, keepAliveMs: 89 },
    });
    expect([server.requestTimeout, server.headersTimeout, server.keepAliveTimeout]).toEqual([1234, 567, 89]);
    const defaults = createHttpServer([], ok, silentLogger);
    expect([defaults.requestTimeout, defaults.headersTimeout, defaults.keepAliveTimeout]).toEqual([
      30_000, 10_000, 5_000,
    ]);
  });

  it("echoes an incoming x-request-id on a run response, an edge error and health", async () => {
    let seen: string | undefined;
    const base = await serve(async (_pipeline, input) => {
      seen = input.headers?.["x-request-id"];
      return { runId: "run-1", status: 200, ...(seen === undefined ? {} : { requestId: seen }), result: { ok: true } };
    });
    const res = await fetch(`${base}/echo`, { headers: { "x-request-id": "req-9" } });
    expect(seen).toBe("req-9");
    expect(res.headers.get("x-request-id")).toBe("req-9");
    expect((await fetch(`${base}/nope`, { headers: { "x-request-id": "req-9" } })).headers.get("x-request-id")).toBe(
      "req-9",
    );
    expect((await fetch(`${base}/health`, { headers: { "x-request-id": "req-9" } })).headers.get("x-request-id")).toBe(
      "req-9",
    );
    expect(res.headers.get("x-kestrel-run-id")).toBe("run-1");
  });

  it("does not echo a request id that is not short printable ASCII", async () => {
    const base = await serve(ok);
    const res = await fetch(`${base}/echo`, { headers: { "x-request-id": "a".repeat(300) } });
    expect(res.headers.get("x-request-id")).toBeNull();
  });
});

describe("handleHttp", () => {
  const routes = [
    parseRoute("GET /echo/:id", "echo"),
    parseRoute("POST /echo", "echo"),
    { ...parseRoute("POST /notes", "note"), files: false },
  ];
  let seen: ContextInput[] = [];
  const run: Runner = async (pipeline, input) => {
    seen.push(input);
    return { runId: "run-1", status: 200, result: { pipeline } };
  };
  afterEach(() => {
    seen = [];
  });

  function requestOf(method: string, target: string, extra: Partial<HttpRequestInput> = {}): HttpRequestInput {
    return {
      method,
      target,
      url: () => new URL(target, "http://localhost"),
      path: (url) => url.pathname,
      headers: {},
      req: { headers: {} },
      routes,
      run,
      read: async () => undefined,
      maxBodyBytes: 1024,
      ...extra,
    };
  }

  function errorOf(body: Uint8Array | string): unknown {
    return JSON.parse(String(body));
  }

  it("refuses a dot segment, an unknown route and a multipart body for a route without files before the pipeline runs", async () => {
    const dot = await handleHttp(
      requestOf("GET", "/x/%2e%2e/echo/1", {
        url: () => {
          throw new Error("the URL of a dot-segment target is not parsed");
        },
      }),
    );
    expect([dot.response.status, dot.reason, dot.pipeline]).toEqual([400, "invalid path: dot segment", undefined]);
    const none = await handleHttp(requestOf("GET", "/nope"));
    expect([none.response.status, none.reason]).toEqual([404, "no route"]);
    expect(errorOf(none.response.body)).toMatchObject({ error: "no route for GET /nope", code: "NOT_FOUND" });
    const routed: string[] = [];
    const multipart = await handleHttp(
      requestOf("POST", "/notes", {
        headers: { "content-type": "multipart/form-data; boundary=x" },
        routed: (pipeline) => routed.push(pipeline),
      }),
    );
    expect([multipart.response.status, multipart.reason, multipart.pipeline]).toEqual([
      415,
      "this route does not accept multipart/form-data",
      "note",
    ]);
    expect(routed).toEqual(["note"]);
    expect(seen).toEqual([]);
  });

  it("says in the log why a finished run is answered with 500", async () => {
    let seo: unknown = {
      toJSON: () => {
        throw new RangeError("Maximum call stack size exceeded");
      },
    };
    for (let level = 0; level < 1000; level += 1) seo = [seo];
    const handled = await handleHttp(
      requestOf("GET", "/echo/7", {
        run: async () => Promise.resolve({ runId: "run-6", status: 200, result: { id: "7", seo } }),
      }),
    );
    expect([handled.response.status, handled.reason, handled.pipeline]).toEqual([
      500,
      "the answer nests too deep for JSON",
      "echo",
    ]);
  });

  it("matches the path without the mount, names the mounted path in a 404 and in neither case runs with the mount in the trigger name", async () => {
    const mounted = await handleHttp(
      requestOf("GET", "/api/echo/7?x=1", { path: () => "/echo/7", ip: "198.51.100.7" }),
    );
    expect([mounted.response.status, mounted.pipeline]).toEqual([200, "echo"]);
    expect(seen[0]).toMatchObject({
      trigger: { kind: "http", name: "GET /echo/7" },
      params: { id: "7" },
      query: { x: "1" },
      payload: { x: "1" },
      ip: "198.51.100.7",
    });
    const outside = await handleHttp(requestOf("GET", "/other/echo/7", { path: () => null }));
    expect([outside.response.status, outside.reason]).toEqual([404, "no route"]);
    expect(errorOf(outside.response.body)).toMatchObject({ error: "no route for GET /other/echo/7" });
    expect(seen).toHaveLength(1);
  });

  it("hands the body reader the limit and answers its refusal with the declared length", async () => {
    const limits: number[] = [];
    const read = async (maxBytes: number): Promise<Uint8Array> => {
      limits.push(maxBytes);
      return readRequestBody([new TextEncoder().encode(JSON.stringify({ a: 1 }))], maxBytes);
    };
    const parsed = await handleHttp(
      requestOf("POST", "/echo", { headers: { "content-type": "application/json" }, read }),
    );
    expect(parsed.response.status).toBe(200);
    expect(seen[0]?.body).toEqual({ a: 1 });
    const tooLarge = await handleHttp(
      requestOf("POST", "/echo", {
        headers: { "content-type": "application/json" },
        req: { headers: { "content-length": "4096" } },
        read: async (maxBytes) => readRequestBody([], maxBytes, "4096"),
      }),
    );
    expect([tooLarge.response.status, tooLarge.reason, tooLarge.declaredBytes, tooLarge.pipeline]).toEqual([
      413,
      "body exceeds 1024 bytes",
      4096,
      "echo",
    ]);
    expect(limits).toEqual([1024]);
  });

  it("reads JSON with maxJsonBodyBytes, never above maxBodyBytes, multipart with maxBodyBytes and nothing of any other type", async () => {
    const limits: number[] = [];
    const read = async (maxBytes: number): Promise<undefined> => {
      limits.push(maxBytes);
      return undefined;
    };
    const files = [parseRoute("POST /files", "upload")];
    const post = (contentType: string | undefined, extra: Partial<HttpRequestInput>) =>
      handleHttp(
        requestOf("POST", "/files", {
          routes: files,
          headers: contentType === undefined ? {} : { "content-type": contentType },
          read,
          ...extra,
        }),
      );
    await post("application/json", { maxJsonBodyBytes: 64 });
    await post(undefined, { maxJsonBodyBytes: 64 });
    await post("text/plain", { maxJsonBodyBytes: 64 });
    await post("multipart/form-data; boundary=x", { maxJsonBodyBytes: 64 });
    await post("application/json", { maxJsonBodyBytes: 4096 });
    await post("application/json", {});
    expect(limits).toEqual([64, 0, 0, 1024, 1024, 1024]);
  });

  it("holds the bytes of a body until its run has ended, also when the run or the reading rejects", async () => {
    const budget = createBodyBudget({ setting: "limit" });
    const heldInRun: number[] = [];
    const post = (run: Runner, read: HttpRequestInput["read"]) =>
      handleHttp(requestOf("POST", "/echo", { headers: { "content-type": "application/json" }, budget, run, read }));
    const reading: HttpRequestInput["read"] = (maxBytes, _multipart, lease) =>
      readRequestBody([new TextEncoder().encode('{"a":1}')], maxBytes, "7", undefined, lease);
    const answering: Runner = async () => {
      heldInRun.push(budget.bufferedBytes);
      return { runId: "run-1", status: 200, result: {} };
    };
    expect((await post(answering, reading)).response.status).toBe(200);
    expect([heldInRun, budget.bufferedBytes]).toEqual([[7], 0]);
    await expect(post(() => Promise.reject(new Error("store gone")), reading)).rejects.toThrow("store gone");
    await expect(
      post(() => {
        throw new Error("no such pipeline");
      }, reading),
    ).rejects.toThrow("no such pipeline");
    expect(budget.bufferedBytes).toBe(0);
    const broken = await post(answering, async (_maxBytes, _multipart, lease) => {
      lease?.take(5);
      throw new Error("spool gone");
    });
    expect([broken.response.status, budget.bufferedBytes]).toEqual([400, 0]);
  });

  it("answers a GET whose If-None-Match matches the ETag of the run with 304", async () => {
    const tagged: Runner = async () => ({
      runId: "run-1",
      status: 200,
      result: { ok: true },
      headers: { etag: '"v1"' },
    });
    const handled = await handleHttp(
      requestOf("GET", "/echo/1", { run: tagged, headers: { "if-none-match": '"v1"' } }),
    );
    expect(handled.response.status).toBe(304);
  });
});

describe("jsonBodyLimit", () => {
  it("is the smaller of maxJsonBodyBytes and maxBodyBytes, each at its default when unset", () => {
    expect(jsonBodyLimit()).toBe(DEFAULT_MAX_JSON_BODY_BYTES);
    expect(jsonBodyLimit(DEFAULT_MAX_BODY_BYTES, 4 * 1024 * 1024)).toBe(4 * 1024 * 1024);
    expect(jsonBodyLimit(512 * 1024, 4 * 1024 * 1024)).toBe(512 * 1024);
    expect(jsonBodyLimit(512 * 1024)).toBe(512 * 1024);
    expect(jsonBodyLimit(undefined, 64)).toBe(64);
  });
});

describe("bodyRefusal", () => {
  const request = (code?: string) => ({
    headers: {},
    socket: code === undefined ? null : { errored: Object.assign(new Error("socket"), { code }) },
  });

  it("answers an HTTP parser error on the socket as malformed framing", () => {
    const refusal = bodyRefusal(new Error("aborted"), request("HPE_INVALID_CHUNK_SIZE"));
    expect(refusal.response.status).toBe(400);
    expect(refusal.reason).toBe("invalid body: malformed HTTP framing");
    expect(JSON.parse(String(refusal.response.body))).toMatchObject({ error: "invalid body: malformed HTTP framing" });
  });

  it("keeps the closed-connection reason for a reset and other socket errors", () => {
    expect(bodyRefusal(new Error("aborted"), request("ECONNRESET")).reason).toBe(
      "body not received: connection closed",
    );
    expect(bodyRefusal(new Error("aborted"), request("EPIPE")).reason).toBe("body not received: connection closed");
    expect(bodyRefusal(new Error("aborted"), request("HPE_INVALID_EOF_STATE")).reason).toBe(
      "body not received: connection closed",
    );
  });

  it("keeps the text of an error it does not know out of the answer and names it in the log reason", () => {
    const unknown = Object.assign(new Error("EIO: i/o error, read '/srv/spool/upload-7'"), { code: "EIO" });
    const refusal = bodyRefusal(unknown, request());
    expect(refusal.response.status).toBe(400);
    expect(JSON.parse(String(refusal.response.body))).toMatchObject({
      error: "the request body could not be read",
      code: "VALIDATION",
    });
    expect(refusal.reason).toBe("body not read: EIO: i/o error, read '/srv/spool/upload-7'");
    expect(bodyRefusal("gone", request()).reason).toBe("body not read: gone");
  });

  it("tells the caller what is wrong with a body that arrived", async () => {
    const refusalOf = async (contentType: string, body: string) => {
      const refusal = bodyRefusal(
        await parseRequestBody(contentType, Buffer.from(body)).catch((error: unknown) => error),
        request(),
      );
      return [boundaryCast<{ error: string }>(JSON.parse(String(refusal.response.body)), "json").error, refusal.reason];
    };
    expect(await refusalOf("application/json", "[1]")).toEqual([
      "invalid body: body must be a JSON object",
      "invalid body: body must be a JSON object",
    ]);
    expect(await refusalOf("multipart/form-data", "x")).toEqual([
      "invalid body: invalid multipart body: missing or malformed boundary",
      "invalid multipart body: missing or malformed boundary",
    ]);
    const [error, reason] = await refusalOf("application/json", "{");
    expect(error).toMatch(/^invalid body: .*JSON/);
    expect(reason).toBe("invalid body: malformed JSON");
  });

  it("refuses bytes that are not UTF-8 with the place they begin at, and takes every character that is", async () => {
    const parsed = (contentType: string, body: Buffer) =>
      parseRequestBody(contentType, body).catch((error: unknown) => bodyRefusal(error, request()).reason);
    const form = (part: Buffer, name = "title") =>
      Buffer.concat([
        Buffer.from('--x\r\ncontent-disposition: form-data; name="'),
        Buffer.from(name, "latin1"),
        Buffer.from('"\r\n\r\n'),
        part,
        Buffer.from("\r\n--x--\r\n"),
      ]);
    const multipart = "multipart/form-data; boundary=x";
    expect(await parsed("application/json", Buffer.from('{"title":"Käse"}', "latin1"))).toBe(
      "invalid body: the body is not UTF-8: no character begins at byte 11; send it encoded as UTF-8",
    );
    expect(await parsed(multipart, form(Buffer.from("ab\u00e4c", "latin1")))).toBe(
      'invalid body: the field "title" is not UTF-8: no character begins at byte 2; send it encoded as UTF-8',
    );
    expect(await parsed(multipart, form(Buffer.from([0xe2, 0x82])))).toBe(
      'invalid body: the field "title" is not UTF-8: no character begins at byte 0; send it encoded as UTF-8',
    );
    for (const [bytes, at] of [
      [[0x61, 0xef], 1],
      [[0x61, 0xef, 0xbf], 1],
      [[0xef, 0x61], 0],
      [[0xef, 0xbf, 0x61], 0],
    ] as const) {
      expect(await parsed(multipart, form(Buffer.from(bytes)))).toBe(
        `invalid body: the field "title" is not UTF-8: no character begins at byte ${at}; send it encoded as UTF-8`,
      );
    }
    expect(await parsed(multipart, form(Buffer.from("x"), "K\u00e4se"))).toBe(
      "invalid body: the header of a part is not UTF-8: no character begins at byte 39; send it encoded as UTF-8",
    );
    const text = "\ufeffK\u00e4se \ufffd \u{1f9c0}\u0000\ufffe";
    expect(await parsed("application/json", Buffer.from(JSON.stringify({ text })))).toMatchObject({
      payload: { text },
    });
    expect(await parsed(multipart, form(Buffer.from(text)))).toMatchObject({ payload: { title: text } });
  });
});
