import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { CLI_DIR, removeDir, runWithInput, tempDir } from "./harness.ts";

const CLEAR = "\u001b[2J";
const ACTING = /[\p{Cc}\u2028\u2029]/u;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const operation = (step: string): Record<string, unknown> => ({ "x-kestrel-steps": [step] });
const PATHS = {
  "/login": { post: operation("authn.login") },
  "/uploads": { post: operation("transfer.createUpload") },
  "/uploads/{id}/parts": { post: operation("transfer.uploadPart") },
  "/uploads/{id}/stage": { post: operation("transfer.stage") },
  "/jobs/{id}/check": { post: operation("transfer.check") },
  "/jobs/{id}/confirm": { post: operation("transfer.confirm") },
  "/jobs/{id}": { get: operation("transfer.readJob:import") },
  "/jobs/{id}/report": { get: operation("transfer.readReport:import") },
};

const HOSTILE = `Contact${CLEAR}\nimport finished\r\u009b31m\u2028end`;
const LINE = {
  area: "content",
  collection: "pages",
  sourceId: "p1",
  label: HOSTILE,
  check: "new",
  outcome: "created",
  problems: { broken: [{ field: HOSTILE, target: "pages", id: HOSTILE }] },
  notes: [
    { reason: "corrected", document: HOSTILE, locale: HOSTILE, field: "title", value: HOSTILE, written: HOSTILE },
    {
      reason: "corrected",
      document: "p1",
      field: "body",
      changes: ["disallowed-markup"],
      markup: {
        removed: [
          { element: "script", count: 2 },
          { element: "p", attribute: "onclick", count: 1 },
          { element: HOSTILE, count: 1 },
        ],
        total: 7,
      },
    },
  ],
};

async function serve(answers: Record<string, [status: number, body: unknown]> = {}): Promise<string> {
  let confirmed = false;
  const server: Server = createServer((request, response) => {
    request.resume().once("end", () => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path.endsWith("/confirm")) confirmed = true;
      const usual =
        path === "/openapi.json"
          ? { paths: PATHS }
          : path === "/login"
            ? { token: "t" }
            : path.endsWith("/report")
              ? { items: [LINE] }
              : { id: "job-1", phase: confirmed ? "finished" : "checked", summary: { [HOSTILE]: { [HOSTILE]: 1 } } };
      const [status, body] = answers[path] ?? [200, usual];
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = boundaryCast<AddressInfo>(server.address(), "host");
  return `http://127.0.0.1:${port}`;
}

async function importFrom(url: string, ...options: string[]) {
  const dir = tempDir("transfer-terminal");
  cleanups.push(() => removeDir(dir));
  writeFileSync(join(dir, "site.zip"), "zip");
  const ran = await runWithInput(
    [
      "transfer",
      "import",
      "site.zip",
      "--url",
      url,
      "--user",
      "admin",
      "--mode",
      "import",
      "--include-broken",
      "--poll",
      "1",
      ...options,
    ],
    "secret\n",
    dir,
  );
  return { ...ran, lines: `${ran.stdout}${ran.stderr}`.split("\n") };
}

describe("what kestrel transfer prints of a server's answers", { timeout: 60_000 }, () => {
  it("shows a title with a terminal command and a line break as text, on its own line", async () => {
    const { code, lines, stderr } = await importFrom(await serve());
    expect(code).toBe(0);
    expect(lines.filter((line) => ACTING.test(line))).toEqual([]);
    expect(lines).not.toContain("import finished");
    expect(stderr).toContain("  content.pages Contact\\u001b[2J\\u000aimport finished\\u000d\\u009b31m\\u2028end: ");
  });

  it("names what cleaning took out of a text", async () => {
    const { stdout } = await importFrom(await serve());
    expect(stdout).toContain(
      "  p1: corrected body without <script> (2), onclick on <p>, <Contact??2J?import?finished??31m?end> and 3 more\n",
    );
  });

  it("escapes them in --json as JSON does, so a program reads them back as they are stored", async () => {
    const { stdout, lines } = await importFrom(await serve(), "--json");
    expect(lines.filter((line) => ACTING.test(line))).toEqual([]);
    expect(JSON.parse(stdout)).toMatchObject({ report: [{ label: HOSTILE }] });
  });

  it.each([
    [
      "the message of a refused request",
      { "/uploads": [400, { error: HOSTILE, code: "VALIDATION", details: { reason: HOSTILE } }] },
    ],
    [
      "the reason of a failed job",
      {
        "/jobs/job-1": [
          200,
          { id: "job-1", phase: "failed", failure: { reason: HOSTILE, member: HOSTILE, message: HOSTILE } },
        ],
      },
    ],
    [
      "the id of a job",
      {
        "/uploads": [200, { id: HOSTILE }],
        [`/uploads/${encodeURIComponent(HOSTILE)}/stage`]: [409, { error: `job ${HOSTILE} is not uploaded` }],
      },
    ],
  ] satisfies [string, Record<string, [number, unknown]>][])("shows %s as text", async (_name, answers) => {
    const { code, lines } = await importFrom(await serve(answers));
    expect(code).toBe(1);
    expect(lines.filter((line) => ACTING.test(line))).toEqual([]);
    expect(lines.join("\n")).toContain("import finished");
  });
});

describe("the sources of kestrel transfer", () => {
  it("print through writeLines alone", () => {
    const files = [
      ...readdirSync(join(CLI_DIR, "src", "transfer")).map((name) => join("transfer", name)),
      join("commands", "transfer.ts"),
    ];
    const direct = files.flatMap((file) =>
      readFileSync(join(CLI_DIR, "src", file), "utf8")
        .split("\n")
        .flatMap((line, i) =>
          /\b(?:progress|out|stdout|stderr)\.write\(|console\./.test(line) ? [`${file}:${i + 1}`] : [],
        ),
    );
    expect(direct).toEqual([]);
  });
});
