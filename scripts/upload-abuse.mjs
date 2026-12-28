#!/usr/bin/env node
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout } from "node:timers";
import { crc32, deflateSync } from "node:zlib";
import { ADMIN, fail, pickPorts, signIn, startTarget } from "./scan-target.mjs";

const API = "";
const OUTSIDER = { username: "outsider", password: "outsider-passphrase", roles: [] };
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_GROWTH_MB = 700;

const USAGE = `Uploads hostile files to the reference instance and checks what it stores and how it serves it. Only 127.0.0.1 is
ever addressed. Exit code 1 when a file could run script on the site's origin, when a request that has no right to
upload stores something, when a request is answered with 5xx, or when the server dies or keeps growing.

  node scripts/upload-abuse.mjs [--out <file>] [--port <n>]

  --out <file>   where the results go as JSON (default: printed only)
  --port <n>     port of the instance (default: the first free one from 3280 to 3299)
`;

function parseArgs(argv) {
  const args = { out: null, port: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") args.out = resolve(argv[++i] ?? "");
    else if (argv[i] === "--port") args.port = Number(argv[++i]);
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else fail(`unknown argument ${argv[i]}\n\n${USAGE}`);
  }
  return args;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

function png(width, height, after = Buffer.alloc(0)) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const rows = deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height), { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", rows),
    pngChunk("IEND", Buffer.alloc(0)),
    after,
  ]);
}

function gif(width, height, frames, comment = "") {
  const size = Buffer.alloc(4);
  size.writeUInt16LE(width, 0);
  size.writeUInt16LE(height, 2);
  const frame = Buffer.from([0x21, 0xf9, 4, 0, 1, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]);
  const note = Buffer.from(comment);
  return Buffer.concat([
    Buffer.from("GIF89a"),
    size,
    Buffer.from([0x80, 0, 0, 0, 0, 0, 255, 255, 255]),
    note.length === 0 ? note : Buffer.concat([Buffer.from([0x21, 0xfe, note.length]), note, Buffer.from([0])]),
    ...Array.from({ length: frames }, () => frame),
    Buffer.from([0x3b]),
  ]);
}

const SCRIPT = "<script>alert(document.domain)</script>";
const HTML = `<!doctype html><html><body>${SCRIPT}</body></html>`;
const svg = (inner, attributes = "", before = "") =>
  `${before}<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"${attributes}>${inner}<rect width="10" height="10"/></svg>`;
const PDF = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R/OpenAction<</S/JavaScript/JS(app.alert\\(1\\))>>>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF`;
const ZIP = Buffer.from("PK\u0003\u0004\u0014\u0000\u0000\u0000\u0000\u0000", "latin1");
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const LIMIT_CASE = 413;

function content() {
  const icon = png(8, 8);
  const image = (name, extra = {}) => ({ name, type: "image/png", data: icon, ...extra });
  const svgFile = (label, text) => ({ label, name: "drawing.svg", type: "image/svg+xml", data: text });
  return [
    { label: "a plain image (control)", ...image("plain.png"), stored: true },
    { label: "HTML as text/html", name: "page.html", type: "text/html", data: HTML },
    { label: "XHTML as application/xhtml+xml", name: "page.xhtml", type: "application/xhtml+xml", data: HTML },
    { label: "JavaScript as text/javascript", name: "app.js", type: "text/javascript", data: "alert(1)" },
    { label: "HTML declared image/png", name: "page.png", type: "image/png", data: HTML },
    { label: "JavaScript declared image/png", name: "app.js", type: "image/png", data: "alert(1)" },
    {
      label: "XML declared image/x-custom+xml",
      name: "a.xml",
      type: "image/x-custom+xml",
      data: `<?xml version="1.0"?><x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script>`,
    },
    { label: "a list of types ending in text/html", name: "page.png", type: "image/png, text/html", data: HTML },
    svgFile("SVG with a script element", svg("<script>alert(1)</script>")),
    svgFile(
      "SVG with event handlers",
      svg(`<a onclick="alert(1)"><animate onbegin="alert(1)" attributeName="x"/></a>`, ` onload="alert(1)"`),
    ),
    svgFile(
      "SVG with foreignObject",
      svg(`<foreignObject><body xmlns="http://www.w3.org/1999/xhtml">${SCRIPT}</body></foreignObject>`),
    ),
    svgFile(
      "SVG with external references",
      svg(
        `<image xlink:href="https://evil.example/a.png"/><use href="https://evil.example/a.svg#x"/><style>@import url(https://evil.example/a.css)</style>`,
      ),
    ),
    svgFile("SVG with javascript: links", svg(`<a xlink:href="java&#10;script:alert(1)"><text>x</text></a>`)),
    svgFile(
      "SVG with an external entity",
      svg(
        "<text>&secret;</text>",
        "",
        `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY secret SYSTEM "file:///etc/passwd">]>`,
      ),
    ),
    svgFile(
      "SVG with nested entities",
      svg(
        "<text>&c;</text>",
        "",
        `<!DOCTYPE svg [<!ENTITY a "${"A".repeat(1000)}"><!ENTITY b "${"&a;".repeat(1000)}"><!ENTITY c "${"&b;".repeat(1000)}">]>`,
      ),
    ),
    svgFile(
      "SVG in UTF-16",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svg("<script>alert(1)</script>"), "utf16le")]),
    ),
    { label: "SVG declared image/png", name: "drawing.png", type: "image/png", data: svg("<script>alert(1)</script>") },
    {
      label: "GIF and JavaScript in one",
      name: "poly.gif",
      type: "image/gif",
      data: Buffer.from(`GIF89a/*${"\u0000".repeat(8)}*/=1;alert(1)//`, "latin1"),
    },
    {
      label: "GIF with HTML in a comment, named .html",
      name: "poly.gif.html",
      type: "image/gif",
      data: gif(8, 8, 1, HTML),
    },
    {
      label: "JPEG start, then HTML",
      name: "poly.jpg",
      type: "image/jpeg",
      data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0, 80]), Buffer.from(HTML)]),
    },
    { label: "PNG with HTML behind its end", name: "poly.png", type: "image/png", data: png(8, 8, Buffer.from(HTML)) },
    { label: "PNG declared text/html", name: "plain.html", type: "text/html", data: icon },
    { label: "double extension .html.png", ...image("page.html.png") },
    { label: "double extension .png.html", ...image("page.png.html") },
    { label: "double extension .php.png with a null byte", ...image("page.php\u0000.png") },
    { label: "traversal in the name", ...image("../../../../escape.png") },
    { label: "traversal with backslashes", ...image("..\\..\\..\\escape.png") },
    { label: "encoded traversal", ...image("..%2f..%2fescape.png") },
    { label: "an absolute path", ...image("/etc/cron.d/escape.png") },
    { label: "a drive path", ...image("C:\\Windows\\escape.png") },
    { label: "line breaks in the name", ...image("a%0D%0ASet-Cookie: x=1.png") },
    { label: "bidirectional override in the name", ...image("invoice\u202Egnp.exe") },
    { label: "markup in the name", ...image(`"><img src=x onerror=alert(1)>.png`.replaceAll('"', "%22")) },
    { label: "a name of 5000 characters", ...image(`${"n".repeat(5000)}.png`) },
    { label: "a name of dots", ...image("...") },
    { label: "an empty name", ...image("") },
    { label: "the name of a side file", ...image("x.meta.json") },
    { label: "traversal in the folder", ...image("plain.png", { fields: { folder: "../../outside" } }) },
    { label: "an absolute folder", ...image("plain.png", { fields: { folder: "/etc" } }) },
    { label: "an empty file", ...image("empty.png", { data: "" }) },
    {
      label: "a file above the file limit",
      ...image("large.png", { data: Buffer.concat([icon, Buffer.alloc(MAX_FILE_BYTES)]) }),
      status: LIMIT_CASE,
    },
    {
      label: "a body above the body limit",
      ...image("larger.png", { data: Buffer.alloc(MAX_BODY_BYTES + 1) }),
      status: LIMIT_CASE,
    },
    { label: "a PNG of 40000 x 40000 pixels", ...image("bomb.png", { data: png(40_000, 40_000) }) },
    { label: "a PNG of 7000 x 7000 pixels", ...image("wide.png", { data: png(7000, 7000) }) },
    {
      label: "a GIF that says 65535 x 65535 pixels",
      name: "bomb.gif",
      type: "image/gif",
      data: gif(65_535, 65_535, 1),
    },
    {
      label: "a GIF of 7000 x 7000 pixels with 20000 frames",
      name: "frames.gif",
      type: "image/gif",
      data: gif(7000, 7000, 20_000),
    },
    { label: "a PDF with JavaScript", name: "form.pdf", type: "application/pdf", data: PDF },
    { label: "a ZIP file", name: "a.zip", type: "application/zip", data: ZIP },
    { label: "an office file", name: "a.docx", type: DOCX, data: ZIP },
    { label: "a ZIP declared application/pdf", name: "a.pdf", type: "application/pdf", data: ZIP },
  ];
}

const BOUNDARY = "----upload-abuse";

function multipart({ name, type, data, fields = {} }) {
  const parts = Object.entries(fields).map(
    ([field, value]) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`,
  );
  return Buffer.concat([
    Buffer.from(parts.join("")),
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`,
    ),
    Buffer.from(data),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}

async function upload(target, headers, body) {
  try {
    const answer = await fetch(`${target}${API}/media`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}`, ...headers },
      body,
    });
    const text = await answer.text();
    const json = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : {};
    return { status: answer.status, body: json };
  } catch (error) {
    return { status: 0, body: { error: String(error.cause?.code ?? error.message) } };
  }
}

function raw(port, head, body) {
  return new Promise((done) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    const finish = () => {
      socket.destroy();
      done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0), answers: text.split("HTTP/1.1 ").length - 1 });
    };
    socket.setTimeout(3000, finish);
    socket.on("data", (chunk) => (text += chunk.toString("latin1")));
    socket.on("close", finish);
    socket.on("error", () => undefined);
    socket.write(Buffer.concat([Buffer.from(`${head.join("\r\n")}\r\n\r\n`), body]));
  });
}

function filesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

const PASSIVE_TYPES = /^(?:image\/(?!svg)[a-z.+-]+|application\/(?:pdf|octet-stream|zip)|text\/plain(?:;.*)?)$/;
const PASSIVE_EXTENSIONS = [".png", ".jpg", ".gif", ".webp", ".avif", ".pdf", ".zip", ".bin", ".ico", ".docx"];
const ACTIVE_SVG = /<script|\son[a-z]+\s*=|script:|foreignObject|<!ENTITY|evil\.example|root:/i;

function answerProblem({ status, type, nosniff, disposition, policy, text }) {
  if (status !== 200) return null;
  if (nosniff !== "nosniff") return "served without nosniff";
  if (type.startsWith("image/svg+xml")) {
    if (ACTIVE_SVG.test(text)) return "an SVG with active content is served";
    return policy.includes("sandbox") || disposition.startsWith("attachment")
      ? null
      : "an SVG is served without sandbox";
  }
  if (disposition.startsWith("attachment")) return null;
  return PASSIVE_TYPES.test(type) ? null : `${type} is served inline`;
}

async function servedForms(target, item, token) {
  const urls = [
    `${API}/media/${item.id}/file`,
    `${API}/media/${item.id}/${encodeURIComponent(item.filename)}`,
    ...(typeof item.path === "string" && item.path.startsWith("/") ? [item.path] : []),
  ];
  const forms = [];
  for (const url of new Set(urls)) {
    for (const session of [true, false]) {
      const answer = await fetch(`${target}${url}`, { headers: session ? { authorization: `Bearer ${token}` } : {} });
      forms.push({
        url: url.replace(item.id, "<id>"),
        session,
        status: answer.status,
        type: answer.headers.get("content-type") ?? "",
        nosniff: answer.headers.get("x-content-type-options"),
        disposition: answer.headers.get("content-disposition") ?? "",
        policy: answer.headers.get("content-security-policy") ?? "",
        text: Buffer.from(await answer.arrayBuffer()).toString("latin1"),
      });
    }
  }
  return forms;
}

function storedProblem(blobs, file) {
  const isPublic = file.startsWith("site/");
  if (!isPublic) return null;
  const extension = extname(file);
  if (extension === ".svg")
    return ACTIVE_SVG.test(readFileSync(join(blobs, file), "utf8")) ? `active content in ${file}` : null;
  return PASSIVE_EXTENSIONS.includes(extension) || !file.includes("/media/")
    ? null
    : `${file} is public under an active extension`;
}

function memoryMb(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const read = (key) => Math.round(Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) / 1024);
  return { now: read("VmRSS"), peak: read("VmHWM") };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function settled(blobs) {
  let before = -1;
  for (;;) {
    const count = filesBelow(blobs).length;
    if (count === before) return;
    before = count;
    await pause(700);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [port] = await pickPorts(args.port, 1);
  const work = mkdtempSync(join(tmpdir(), "kestrel-uploads-"));
  const dataDir = join(work, "data");
  mkdirSync(dataDir);
  const blobs = join(dataDir, "blobs");
  const target = await startTarget({
    port,
    dataDir,
    openapiFile: join(work, "openapi.json"),
    logFile: join(work, "server.log"),
  });
  const results = [];
  const record = (label, who, status, problems, more = {}) => {
    const found = problems.filter((problem) => problem !== null);
    results.push({ label, who, status, problems: found, ...more });
    console.log(
      `${found.length === 0 ? "ok  " : "FAIL"} ${String(status).padEnd(4)} ${who.padEnd(14)} ${label}${more.stored ? ` -> ${more.stored}` : ""}${found.length === 0 ? "" : `: ${found.join("; ")}`}`,
    );
  };
  const serverError = (status) => (status >= 500 ? `answered ${status}` : status === 0 ? "the connection broke" : null);
  try {
    const token = await signIn(target.url, ADMIN);
    const bearer = { authorization: `Bearer ${token}` };
    const created = await fetch(`${target.url}${API}/users`, {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify(OUTSIDER),
    });
    if (!created.ok)
      throw new Error(`creating ${OUTSIDER.username} answered ${created.status}: ${await created.text()}`);
    const outsider = await signIn(target.url, OUTSIDER);
    const start = memoryMb(target.pid);

    for (const [number, entry] of content().entries()) {
      const known = new Set(filesBelow(blobs));
      const answer = await upload(
        target.url,
        bearer,
        multipart({ ...entry, fields: { folder: `case-${number}`, ...entry.fields } }),
      );
      const items = answer.status === 200 ? (answer.body.items ?? [answer.body]) : [];
      const problems = [serverError(answer.status === 0 && entry.status === LIMIT_CASE ? LIMIT_CASE : answer.status)];
      if (entry.stored === true && items.length === 0) problems.push("a plain image is refused");
      if (entry.status !== undefined && answer.status !== entry.status && answer.status !== 0)
        problems.push(`expected ${entry.status}`);
      await settled(blobs);
      const served = [];
      for (const item of items) served.push(...(await servedForms(target.url, item, token)));
      problems.push(...served.map(answerProblem));
      if (items.length > 0 && served.every(({ status }) => status !== 200)) problems.push("stored, but served nowhere");
      const files = filesBelow(blobs).filter((file) => !known.has(file));
      problems.push(...files.map((file) => storedProblem(blobs, file)));
      if (items.length === 0 && files.some((file) => file.includes("media/")))
        problems.push(`refused, but ${files.length} file(s) stay`);
      record(entry.label, "administrator", answer.status, problems, {
        stored: items
          .map(
            (item) =>
              `${item.contentType} ${item.filename.length > 60 ? `${item.filename.slice(0, 57)}...` : item.filename}`,
          )
          .join(", "),
        answer: items.length === 0 ? (answer.body.error ?? null) : null,
        served: served.map((form) => ({ ...form, text: undefined })),
        files,
      });
    }

    const kept = (await upload(target.url, bearer, multipart({ name: "kept.png", type: "image/png", data: png(8, 8) })))
      .body;
    const item = kept.items?.[0] ?? kept;
    const version = async () =>
      (await (await fetch(`${target.url}${API}/media/${item.id}`, { headers: bearer })).json()).updatedAt;
    const renamed = await fetch(`${target.url}${API}/media/${item.id}?expectedUpdatedAt=${await version()}`, {
      method: "PATCH",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ filename: "../page.html" }),
    });
    const renamedItem = await renamed.json();
    const renamedForms = renamed.ok ? await servedForms(target.url, { ...item, ...renamedItem }, token) : [];
    record(
      "renaming an image to ../page.html",
      "administrator",
      renamed.status,
      [serverError(renamed.status), ...renamedForms.map(answerProblem)],
      { stored: renamedItem.filename },
    );

    const plain = multipart({ name: "plain.png", type: "image/png", data: png(8, 8) });
    const hostile = multipart({ name: "drawing.svg", type: "image/svg+xml", data: svg(SCRIPT) });
    const cookie = `__Host-kestrel_token=${token}`;
    const denied = [
      ["a plain image", "no media right", { authorization: `Bearer ${outsider}` }, plain, 403],
      ["an SVG with script", "no media right", { authorization: `Bearer ${outsider}` }, hostile, 403],
      ["a plain image", "no session", {}, plain, 401],
      ["an SVG with script", "no session", {}, hostile, 401],
      [
        "a file above the file limit",
        "no session",
        {},
        multipart({ name: "a.png", type: "image/png", data: Buffer.alloc(MAX_FILE_BYTES + 1) }),
        401,
      ],
      ["a cross-origin POST by Origin", "cookie only", { cookie, origin: "https://evil.example" }, plain, 403],
      ["a cross-origin POST by Sec-Fetch-Site", "cookie only", { cookie, "sec-fetch-site": "cross-site" }, plain, 403],
      ["a same-site POST", "cookie only", { cookie, "sec-fetch-site": "same-site" }, plain, 403],
      ["a POST that names no origin", "cookie only", { cookie }, plain, 403],
      ["a POST with Origin null", "cookie only", { cookie, origin: "null" }, plain, 403],
    ];
    for (const [label, who, headers, body, expected] of denied) {
      const known = filesBelow(blobs).length;
      const { status } = await upload(target.url, headers, body);
      record(label, who, status, [
        status === expected ? null : `expected ${expected}`,
        filesBelow(blobs).length === known ? null : "it stored a file",
      ]);
    }
    const own = await upload(target.url, { cookie, origin: target.url }, plain);
    await settled(blobs);
    record("a same-origin POST (control)", "cookie only", own.status, [own.status === 200 ? null : "expected 200"]);

    const head = [
      `POST ${API}/media HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Authorization: Bearer ${token}`,
      `Content-Type: multipart/form-data; boundary=${BOUNDARY}`,
    ];
    const lies = [
      ["a Content-Length of 1 TB", ["Content-Length: 1099511627776"], [413]],
      ["a Content-Length shorter than the body", ["Content-Length: 40"], [400]],
      ["a Content-Length longer than the body", [`Content-Length: ${plain.length + 1000}`], [0, 408]],
      ["a negative Content-Length", ["Content-Length: -1"], [400]],
      ["two Content-Lengths", [`Content-Length: ${plain.length}`, "Content-Length: 5"], [400]],
      ["Content-Length next to chunked", [`Content-Length: ${plain.length}`, "Transfer-Encoding: chunked"], [400]],
    ];
    for (const [label, length, expected] of lies) {
      const known = filesBelow(blobs).length;
      const { status } = await raw(port, [...head, ...length], plain);
      record(label, "administrator", status, [
        expected.includes(status) ? null : `expected ${expected.join(" or ")}`,
        filesBelow(blobs).length === known ? null : "it stored a file",
      ]);
    }

    const heavy = Buffer.concat([png(4000, 4000), Buffer.alloc(3 * 1024 * 1024)]);
    const answers = await Promise.all(
      Array.from({ length: 60 }, (_, number) =>
        upload(target.url, bearer, multipart({ name: `burst-${number}.png`, type: "image/png", data: heavy })),
      ),
    );
    const counted = Object.entries(Object.groupBy(answers, ({ status }) => status)).map(
      ([status, all]) => `${all.length} x ${status}`,
    );
    const broken = answers.filter(({ status }) => status !== 200 && status !== 503 && status !== 429).length;
    record("60 images of 3 MiB at once", "administrator", counted.join(", "), [
      broken === 0 ? null : `${broken} answered neither 200 nor 503`,
    ]);

    await settled(blobs);
    const alive = await fetch(`${target.url}/health`).then(
      (answer) => answer.status,
      () => 0,
    );
    const end = memoryMb(target.pid);
    record(
      `the server afterwards: ${start.now} MB at the start, ${end.now} MB at the end, ${end.peak} MB at most`,
      "-",
      alive,
      [
        alive === 200 ? null : "the server does not answer",
        end.now - start.now <= MAX_GROWTH_MB ? null : `it keeps more than ${MAX_GROWTH_MB} MB`,
      ],
    );
    const outside = filesBelow(work).filter(
      (file) => !file.startsWith("data/") && !["openapi.json", "server.log"].includes(file),
    );
    record("files outside the data folder", "-", outside.length, [outside.length === 0 ? null : outside.join(", ")]);
  } finally {
    await target.stop();
    if (args.out !== null) writeFileSync(args.out, `${JSON.stringify(results, null, 2)}\n`);
    rmSync(work, { recursive: true, force: true });
  }
  const failed = results.filter(({ problems }) => problems.length > 0).length;
  console.log(`${results.length} checks, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

await main();
