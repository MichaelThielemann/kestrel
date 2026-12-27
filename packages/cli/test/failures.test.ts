import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { copyDatabase } from "../src/databaseCopy.ts";
import { importProjectCore } from "../src/projectCore.ts";
import { describedLines, describeThrown } from "../src/thrown.ts";
import { TransferClient, TransferError, type TransferStep } from "../src/transfer/client.ts";
import { runImport } from "../src/transfer/import.ts";
import { networkCause, shownUrl } from "../src/transfer/network.ts";
import { quotaError } from "../../../test-fixtures/quotaError.ts";
import { CLI_DIR, refusingAddress, removeDir, runCli, runWithInput, tempDir } from "./harness.ts";

const dirs: string[] = [];
const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function scratch(label: string): string {
  const dir = tempDir(label);
  dirs.push(dir);
  return dir;
}

function installAt(dir: string, name: string, version: string, source: string): void {
  const pkgDir = join(dir, "node_modules", name);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name, version, type: "module", exports: { ".": "./index.js", "./run": "./index.js" } }),
  );
  writeFileSync(join(pkgDir, "index.js"), source);
}

const cliVersion = boundaryCast<{ version: string }>(
  JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8")),
  "json",
).version;

describe("describeThrown", () => {
  it("names the reason of a storage error with its code and gives the fix as a line of its own", () => {
    const lines = describedLines(
      describeThrown(
        "the export",
        Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
      ),
    );
    expect(lines).toMatch(/^the export failed: .+ \(ENOSPC: no space left on device, write\)\nhint: free space/);
  });

  it("names an exhausted quota, for which Node has no name, and gives its fix", () => {
    expect(describedLines(describeThrown("the export", quotaError()))).toBe(
      "the export failed: no space left (UNKNOWN: unknown error, write)\nhint: free space or raise the quota\n",
    );
  });

  it("keeps the message of any other error behind what failed", () => {
    expect(describedLines(describeThrown("check", new Error("the config names no module")))).toBe(
      "check failed: the config names no module\n",
    );
    expect(
      describeThrown(
        "check",
        Object.assign(new Error("ENOENT: no such file or directory, open 'a.zip'"), { code: "ENOENT" }),
      ).message,
    ).toContain("a.zip");
  });
});

describe("networkCause", () => {
  const thrown = (code: string, message = "inner"): TypeError =>
    new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

  it("puts the codes of refused, unresolved, dropped and untrusted connections into words", () => {
    expect(networkCause(thrown("ECONNREFUSED"))).toBe("nothing accepts connections there (ECONNREFUSED)");
    expect(networkCause(thrown("ENOTFOUND"))).toBe("the host name does not resolve (ENOTFOUND)");
    expect(networkCause(thrown("UND_ERR_SOCKET"))).toBe("the connection was closed before the answer (UND_ERR_SOCKET)");
    expect(networkCause(thrown("DEPTH_ZERO_SELF_SIGNED_CERT"))).toBe(
      "the certificate of the server is not accepted (DEPTH_ZERO_SELF_SIGNED_CERT)",
    );
  });

  it("says that the cause is unknown and keeps the inner text for any other", () => {
    expect(networkCause(thrown("E_OTHER", "bad port"))).toBe("cause unknown (bad port)");
    expect(networkCause(new TypeError("fetch failed"))).toBe("cause unknown (fetch failed)");
  });

  it("shows an address without its credentials and query", () => {
    expect(shownUrl("https://ada:pass-phrase@example.org/api/openapi.json?token=abc")).toBe(
      "https://example.org/api/openapi.json",
    );
    expect(shownUrl("./openapi.json")).toBe("./openapi.json");
    expect(shownUrl("https://ada:pass/phrase@example.org:port/openapi.json?token=abc")).toBe(
      "https://example.org:port/openapi.json",
    );
    expect(shownUrl("ftp://ada:pass-phrase@example.org/openapi.json")).toBe("ftp://example.org/openapi.json");
    expect(shownUrl("https:/ada:pass-phrase@example.org/openapi.json?token=abc")).toBe(
      "https:/example.org/openapi.json",
    );
    expect(shownUrl("https:ada:pass phrase@example.org/openapi.json")).toBe("https:example.org/openapi.json");
    expect(shownUrl("//ada:pass-phrase@example.org/openapi.json?next=http://example.org/")).toBe(
      "//example.org/openapi.json",
    );
    expect(shownUrl("//ada@example.org/openapi.json")).toBe("//example.org/openapi.json");
    expect(shownUrl("ada:pass-phrase@example.org/openapi.json")).toBe("example.org/openapi.json");
    expect(shownUrl("./descriptions/site@2.json")).toBe("./descriptions/site@2.json");
  });

  it("leaves the credentials out of an address the inner text quotes", () => {
    expect(
      networkCause(
        new TypeError(
          "Request cannot be constructed from a URL that includes credentials: https://ada:pass phrase@example.org/openapi.json",
        ),
      ),
    ).toBe(
      "cause unknown (Request cannot be constructed from a URL that includes credentials: https://example.org/openapi.json)",
    );
  });
});

describe("kestrel transfer: a server that does not answer as expected", () => {
  const exportFrom = (url: string, ...more: string[]) =>
    runWithInput(
      ["transfer", "export", "--url", url, "--user", "ada", "--users", ...more],
      "a long enough password\n",
      scratch("transfer-failure"),
    );
  const paths = [
    "authn.login=POST /login",
    "transfer.startExport=POST /exports",
    "transfer.job=GET /jobs/{id}",
    "transfer.exportPart=GET /parts/{id}",
  ].flatMap((path) => ["--path", path]);

  async function answering(status: number, type: string, body: string): Promise<string> {
    const server = createServer((_request, response) => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closing.push(() => new Promise((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${boundaryCast<AddressInfo>(server.address(), "host").port}`;
  }

  async function refusing(): Promise<string> {
    const { url, release } = await refusingAddress();
    closing.push(release);
    return url;
  }

  it("names the address and why nothing answered, for the description and for a request", async () => {
    const url = await refusing();
    const described = await exportFrom(url);
    expect(described.code).toBe(1);
    expect(described.stderr).toContain(
      `cannot read the API description at ${url}/openapi.json, so the operations of authn.login, transfer.startExport, transfer.job, transfer.exportPart are unknown: nothing accepts connections there (ECONNREFUSED)\nhint: check that --url names the API of the site`,
    );
    const requested = await exportFrom(url, ...paths);
    expect(requested.code).toBe(1);
    expect(requested.stderr).toContain(
      `kestrel transfer: authn.login: no answer from ${url}/login: nothing accepts connections there (ECONNREFUSED)\n`,
    );
    expect(described.stderr + requested.stderr).not.toContain("fetch failed");
  });

  it("refuses an address of the description that holds credentials or cannot be read, and never prints them", async () => {
    const url = await refusing();
    const refused = await exportFrom(url, "--openapi", "https://ada:pass-phrase@example.org/openapi.json");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "cannot read the API description at https://example.org/openapi.json, so the operations of authn.login, transfer.startExport, transfer.job, transfer.exportPart are unknown: the address holds a user name or a password, which is not sent\nhint: download the description and give the file with --openapi <file>\n",
    );
    for (const address of [
      "https://ada:pass-phrase@example.org:port/",
      "HTTPS://ada:pass-phrase@example.org/",
      "ftp://ada:pass-phrase@example.org/openapi.json",
      "https:/ada:pass-phrase@example.org/openapi.json",
      "https:ada:pass-phrase@example.org/openapi.json",
      "//ada:pass-phrase@example.org/openapi.json",
      "ada:pass-phrase @example.org/openapi.json",
    ]) {
      const other = await exportFrom(url, "--openapi", address);
      expect(other.code, address).toBe(1);
      expect(other.stderr, address).toContain("cannot read the API description at");
      expect(refused.stderr + other.stderr + other.stdout, address).not.toMatch(/ada|pass-phrase/);
    }
  });

  it("names the status and the type of an answer that is not a Kestrel server's, and never prints its body", async () => {
    const url = await answering(502, "text/html; charset=utf-8", "<html><body>proxy page</body></html>");
    const refused = await exportFrom(url, ...paths);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `authn.login: 502 from ${url}/login, and the answer (text/html) is none of a Kestrel server\nhint: check that --url`,
    );
    expect(refused.stderr).not.toContain("proxy page");
  });

  it("names the address when a success carries no JSON object, and a description that is no JSON", async () => {
    const url = await answering(200, "text/html", "<html></html>");
    expect((await exportFrom(url, ...paths)).stderr).toContain(
      `authn.login: ${url}/login answered 200 without a JSON object\nhint: check that --url`,
    );
    expect((await exportFrom(url)).stderr).toContain(
      "are unknown: it is no JSON document\nhint: give the description with --openapi",
    );
  });

  it("names the run to look for in the log of the server when the server failed", async () => {
    const url = await answering(
      500,
      "application/json",
      JSON.stringify({ error: "cause unknown", code: "INTERNAL", runId: "run-7" }),
    );
    expect((await exportFrom(url, ...paths)).stderr).toContain(
      "authn.login: 500 cause unknown; the log of the server has more under run-7",
    );
  });
});

describe("runImport: what is left at the server when a request fails", () => {
  const quiet = { progress: new Writable({ write: (_chunk, _encoding, done) => done() }), pollMs: 1 };
  const choice = {
    mode: "import" as const,
    conflictMode: "skip" as const,
    includeBroken: false,
    removeHiddenBlocks: false,
    removeUndeclared: false,
    omitHiddenBlocks: false,
    partBytes: 1024,
  };

  function client(phases: string[], failing: TransferStep, error: TransferError): TransferClient {
    class Scripted extends TransferClient {
      override async call(step: TransferStep): Promise<Record<string, unknown>> {
        if (step === failing && phases.length === 0) throw error;
        if (step === "transfer.job")
          return { id: "job-1", phase: phases.shift() ?? "finished", failure: null, summary: {} };
        return { id: "job-1", items: [] };
      }

      override async send(): Promise<Response> {
        return new Response("{}");
      }
    }
    return new Scripted("http://127.0.0.1:1", new Map());
  }

  async function failure(run: TransferClient): Promise<string> {
    const file = join(scratch("import-failure"), "site.zip");
    writeFileSync(file, "zip");
    const failed = await runImport(run, file, choice, async () => true, quiet).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(failed instanceof TransferError)) throw new Error("the import did not fail");
    return failed.message;
  }

  it("says whether the import may have begun when the request that starts it fails", async () => {
    expect(
      await failure(client(["checked"], "transfer.confirm", new TransferError("no answer", { uncertain: true }))),
    ).toBe("no answer; it is not known whether the import job-1 began");
    expect(await failure(client(["checked"], "transfer.confirm", new TransferError("409 stale check")))).toBe(
      "409 stale check; the import job-1 did not begin, and nothing was imported",
    );
  });

  it("leaves open whether the server goes on when the progress cannot be read", async () => {
    for (const reason of ["no answer", "404 no such job"])
      expect(await failure(client(["checked", "importing"], "transfer.job", new TransferError(reason)))).toBe(
        `${reason}; the import job-1 had begun, and the end of this command does not stop it; whether it still runs is not known, and what it imported stays`,
      );
  });

  it("says what stays when the job was cancelled at the server, and that only the report is missing after a finished one", async () => {
    expect(await failure(client(["checked", "cancelled"], "transfer.report", new TransferError("unused")))).toBe(
      "the job job-1 was cancelled at the server; what it imported until then stays",
    );
    expect(await failure(client(["checked", "finished"], "transfer.report", new TransferError("no answer")))).toBe(
      "no answer; the import job-1 is finished, only its report is missing",
    );
  });
});

describe("a package of the project that does not fit the CLI", () => {
  it("names the exports the installed core lacks", async () => {
    const dir = scratch("core-lacks");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true }));
    installAt(
      dir,
      "@michaelthielemann/kestrel",
      cliVersion,
      "export const boot = () => {}, loadConfig = () => {}, loadModules = () => {}, loadPipelines = () => {}, consoleLogger = {}, silentLogger = {};\n",
    );
    const resolved = await importProjectCore(dir);
    if (resolved.ok) throw new Error("the core was accepted");
    expect(resolved.message).toContain(
      `lacks the export checkBoot, KestrelBootError, which kestrel-cli ${cliVersion} needs`,
    );
  });

  it("names the version and the file of kestrel-ops when it cannot be loaded or exports no runner", async () => {
    const dir = scratch("ops-lacks");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true }));
    installAt(dir, "@michaelthielemann/kestrel-ops", "6.0.0", "export {};\n");
    const lacking = await runCli(["status"], { cwd: dir });
    expect(lacking.code).toBe(2);
    expect(lacking.stderr).toMatch(
      /^kestrel: status failed: @michaelthielemann\/kestrel-ops 6\.0\.0 at .+index\.js exports no runOps, so it runs none of these commands\nhint: install /,
    );
    installAt(dir, "@michaelthielemann/kestrel-ops", "6.0.0", 'import "example-absent";\n');
    const broken = await runCli(["status"], { cwd: dir });
    expect(broken.code).toBe(2);
    expect(broken.stderr).toMatch(
      /^kestrel: status failed: @michaelthielemann\/kestrel-ops 6\.0\.0 at .+index\.js cannot be loaded: Cannot find package 'example-absent'/,
    );
  });
});

describe("copyDatabase", () => {
  it("names the database, that nothing was checked, and why it cannot be copied", () => {
    const dir = scratch("copy-failure");
    const source = join(dir, "notes.db");
    writeFileSync(source, "not a database, but long enough to be read as one");
    expect(() => copyDatabase(source, join(dir, "copy", "notes.db"))).toThrow(
      `copying the database ${source} to ${join(dir, "copy")} failed: `,
    );
    expect(() => copyDatabase(source, join(dir, "copy", "notes.db"))).toThrow(
      / \(file is not a database\); nothing was checked, and the database is unchanged/,
    );
    expect(statSync(source).size).toBeGreaterThan(0);
  });
});
