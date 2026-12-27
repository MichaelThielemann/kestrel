import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "wait-for-ci.mjs");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const FAST = ["--interval", "0.02", "--no-run-timeout", "0.2", "--timeout", "0.3"];

interface Run {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
}

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

const done = (id: number, conclusion: string, event = "push"): Run => ({ id, event, status: "completed", conclusion });
const running = (id: number, event = "push"): Run => ({ id, event, status: "in_progress", conclusion: null });

let server: Server | undefined;
let apiUrl = "";
let answers: Array<{ status: number; runs?: Run[]; headers?: Record<string, string> }> = [];
let requests: Array<{ url: string; authorization: string | undefined }> = [];

beforeEach(async () => {
  answers = [];
  requests = [];
  server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined || answer.status !== 200) {
      response.writeHead(answer?.status ?? 404, answer?.headers).end("{}");
      return;
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ workflow_runs: answer.runs ?? [] }));
  });
  await new Promise<void>((ready) => server?.listen(0, "127.0.0.1", ready));
  const address = server.address();
  apiUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
});

afterEach(async () => {
  if (server !== undefined) await new Promise((closed) => server?.close(closed));
  server = undefined;
});

function wait(args: string[] = FAST, env: Record<string, string> = {}): Promise<Outcome> {
  return new Promise((finish) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      {
        env: {
          ...process.env,
          GITHUB_API_URL: apiUrl,
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_SHA: SHA,
          GITHUB_TOKEN: "token-1",
          ...env,
        },
      },
      (error, stdout, stderr) =>
        finish({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }),
    );
  });
}

describe("waiting for the ci workflow of a commit", () => {
  it("passes when every counting run of the commit succeeded, and asks for that commit's ci.yml runs with the token", async () => {
    answers = [{ status: 200, runs: [done(1, "success"), done(2, "success", "workflow_dispatch")] }];
    const outcome = await wait();
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toMatch(/2 ci run\(s\)/);
    expect(requests[0]?.url).toBe(`/repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${SHA}&per_page=100`);
    expect(requests[0]?.authorization).toBe("Bearer token-1");
  });

  it("fails as soon as a completed run did not succeed, also while another run is still going", async () => {
    answers = [{ status: 200, runs: [done(1, "failure"), running(2)] }];
    const outcome = await wait(["--interval", "0.02", "--timeout", "60"]);
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toMatch(/ci run 1 ended failure/);
  });

  it("fails on a cancelled run", async () => {
    answers = [{ status: 200, runs: [done(1, "cancelled")] }];
    expect((await wait()).code).toBe(1);
  });

  it("waits for a running run and passes once it succeeded", async () => {
    answers = [
      { status: 200, runs: [running(1)] },
      { status: 200, runs: [running(1)] },
      { status: 200, runs: [done(1, "success")] },
    ];
    const outcome = await wait(["--interval", "0.02", "--timeout", "60"]);
    expect(outcome.code).toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(3);
  });

  it("fails when a run is still going after the timeout", async () => {
    answers = [{ status: 200, runs: [running(1)] }];
    const outcome = await wait();
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toMatch(/waiting for ci run 1.*gave up/);
  });

  it("fails when no run exists for the commit after the wait for a first run", async () => {
    answers = [{ status: 200, runs: [] }];
    const outcome = await wait();
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toMatch(/no ci run for .* gh workflow run ci\.yml/);
  });

  it("waits for a run that appears after the tag", async () => {
    answers = [
      { status: 200, runs: [] },
      { status: 200, runs: [running(1)] },
      { status: 200, runs: [done(1, "success")] },
    ];
    expect((await wait(["--interval", "0.02", "--no-run-timeout", "60", "--timeout", "60"])).code).toBe(0);
  });

  it("ignores pull request runs, passing or failing", async () => {
    answers = [{ status: 200, runs: [done(1, "failure", "pull_request"), done(2, "success")] }];
    expect((await wait()).code).toBe(0);
    answers = [{ status: 200, runs: [done(3, "success", "pull_request")] }];
    const onlyPullRequest = await wait();
    expect(onlyPullRequest.code).toBe(1);
    expect(onlyPullRequest.stderr).toMatch(/no ci run/);
  });

  it("fails at once when the API refuses the token or does not know the repository", async () => {
    for (const status of [401, 403, 404]) {
      answers = [{ status }];
      const outcome = await wait(["--interval", "0.02", "--timeout", "60"]);
      expect(outcome.code, String(status)).toBe(1);
      expect(outcome.stderr).toMatch(new RegExp(`answered ${status}`));
    }
  });

  it("retries a server error and passes once the API answers", async () => {
    answers = [{ status: 502 }, { status: 200, runs: [done(1, "success")] }];
    expect((await wait(["--interval", "0.02", "--timeout", "60"])).code).toBe(0);
  });

  it("retries a 403 that is a rate limit and fails on one that is not", async () => {
    const limited: Array<Record<string, string>> = [{ "retry-after": "1" }, { "x-ratelimit-remaining": "0" }];
    for (const headers of limited) {
      answers = [
        { status: 403, headers },
        { status: 200, runs: [done(1, "success")] },
      ];
      expect((await wait(["--interval", "0.02", "--timeout", "60"])).code, JSON.stringify(headers)).toBe(0);
    }
    answers = [{ status: 403, headers: { "x-ratelimit-remaining": "42" } }];
    expect((await wait(["--interval", "0.02", "--timeout", "60"])).code).toBe(1);
  });

  it("gives up on a rate limit that lasts beyond the timeout", async () => {
    answers = [{ status: 403, headers: { "retry-after": "60" } }];
    const outcome = await wait();
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toMatch(/rate limited.*gave up/);
  });

  it("needs the commit and the repository", async () => {
    const outcome = await wait(FAST, { GITHUB_SHA: "" });
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toMatch(/GITHUB_SHA and GITHUB_REPOSITORY are required/);
  });
});
