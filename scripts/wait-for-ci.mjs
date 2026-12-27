#!/usr/bin/env node
const API = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");

function fail(message) {
  process.stderr.write(`wait-for-ci: ${message}\n`);
  process.exit(1);
}

function options(argv) {
  const out = { intervalMs: 30_000, noRunTimeoutMs: 10 * 60_000, timeoutMs: 90 * 60_000 };
  const seconds = (flag, value) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) fail(`${flag} needs a number of seconds`);
    return parsed * 1000;
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--interval") out.intervalMs = seconds("--interval", argv[++i]);
    else if (argv[i] === "--no-run-timeout") out.noRunTimeoutMs = seconds("--no-run-timeout", argv[++i]);
    else if (argv[i] === "--timeout") out.timeoutMs = seconds("--timeout", argv[++i]);
    else fail(`unknown argument ${argv[i]}`);
  }
  return out;
}

async function readRuns(repository, sha) {
  const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let response;
  try {
    response = await fetch(
      `${API}/repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
      { headers },
    );
  } catch (error) {
    return { retry: `the request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const rateLimited =
    response.status === 403 &&
    (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0");
  if (rateLimited) return { retry: "GET workflow runs was rate limited" };
  if ([401, 403, 404].includes(response.status))
    fail(`GET workflow runs answered ${response.status}; the token needs actions: read on ${repository}`);
  if (!response.ok) return { retry: `GET workflow runs answered ${response.status}` };
  const body = await response.json();
  return { runs: Array.isArray(body.workflow_runs) ? body.workflow_runs : [] };
}

async function main() {
  const { intervalMs, noRunTimeoutMs, timeoutMs } = options(process.argv.slice(2));
  const sha = process.env.GITHUB_SHA;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!sha || !repository) fail("GITHUB_SHA and GITHUB_REPOSITORY are required");
  const started = Date.now();
  let last = "";
  for (;;) {
    const { runs, retry } = await readRuns(repository, sha);
    const elapsed = Date.now() - started;
    let state = retry ?? "";
    if (runs !== undefined) {
      const counting = runs.filter((run) => run.event !== "pull_request");
      const failed = counting.filter((run) => run.status === "completed" && run.conclusion !== "success");
      if (failed.length > 0)
        fail(
          `ci run ${failed.map((run) => `${run.id} ended ${run.conclusion}`).join(", ")} for ${sha}; fix it or re-run the failed jobs, then re-run this release`,
        );
      const pending = counting.filter((run) => run.status !== "completed");
      if (counting.length > 0 && pending.length === 0) {
        process.stdout.write(`wait-for-ci: ${counting.length} ci run(s) for ${sha} succeeded\n`);
        return;
      }
      if (counting.length === 0 && elapsed >= noRunTimeoutMs)
        fail(
          `no ci run for ${sha} after ${Math.round(elapsed / 1000)} s; push the commit to a branch the ci workflow watches or start it with gh workflow run ci.yml --ref <branch>`,
        );
      state =
        counting.length === 0
          ? `no ci run for ${sha} yet`
          : `waiting for ci run ${pending.map((run) => run.id).join(", ")} (${pending.map((run) => run.status).join(", ")})`;
    }
    if (elapsed >= timeoutMs) fail(`${state || "ci did not finish"}; gave up after ${Math.round(elapsed / 1000)} s`);
    if (state !== last) process.stdout.write(`wait-for-ci: ${state}\n`);
    last = state;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
