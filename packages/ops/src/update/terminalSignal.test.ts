import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { SignalledCommands, SignalledResult } from "./terminalSignal.fixture.ts";

const tools: ChildProcess[] = [];
afterAll(() => {
  for (const { pid, exitCode, signalCode } of tools.splice(0))
    if (pid !== undefined && exitCode === null && signalCode === null) process.kill(-pid, "SIGKILL");
});

const TOOL = `import { signalledCommands } from ${JSON.stringify(new URL("./terminalSignal.fixture.ts", import.meta.url).href)};
process.stdout.write(JSON.stringify(await signalledCommands(JSON.parse(process.argv[1]))));
`;

async function inTerminal(scenario: SignalledCommands): Promise<SignalledResult[]> {
  const tool = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", TOOL, JSON.stringify(scenario)],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  tools.push(tool);
  let stdout = "";
  let stderr = "";
  tool.stdout.addListener("data", (chunk) => (stdout += String(chunk)));
  tool.stderr.addListener("data", (chunk) => (stderr += String(chunk)));
  const ended = await new Promise((done) => tool.once("close", (code, signal) => done(signal ?? code)));
  expect(ended, stderr).toBe(0);
  const results = boundaryCast<SignalledResult[]>(JSON.parse(stdout), "json");
  expect(results).toHaveLength(scenario.commands.length);
  return results;
}

const deploy = ["deploy"];
const resume = ["resume"];
const rollback = ["rollback"];
const abort = ["abort"];
const SWAP = "relationships/current_droplet";
const START = "actions/start";
const STOP = "actions/stop";
const INSTANCES = "processes/web/stats";

const failed = (result: SignalledResult | undefined): string[] =>
  result?.records.filter((r) => r.endsWith(" failed") && r !== "run-failed failed") ?? ["no result"];

describe.concurrent("Ctrl-C in the terminal while a program of the platform runs", { timeout: 90_000 }, () => {
  it("ends update prepare without a receipt", async () => {
    const [prepared] = await inTerminal({ commands: [{ args: ["prepare"], signal: { call: "processes/web" } }] });
    expect(prepared).toMatchObject({ code: 1, app: "STARTED", release: "6.0.0" });
    expect(prepared?.output).toContain(
      "warning: the running step failed after the signal: cf curl ended by SIGINT\nerror: preflight: interrupted by SIGINT\n",
    );
  });

  it("stops nothing during stage, and leaves the run to update abort during the stop and during the abort itself", async () => {
    const [staged, stopped, aborted, again] = await inTerminal({
      commands: [
        { args: deploy, signal: { call: "stage-package" } },
        { args: deploy, signal: { call: STOP } },
        { args: abort, signal: { call: INSTANCES } },
        { args: abort },
      ],
    });
    expect(staged).toMatchObject({ code: 1, state: "untouched", app: "STARTED" });
    expect(staged?.output).toContain(
      "error: interrupted by SIGINT; the app was not stopped, and production is unchanged\n",
    );
    expect(stopped).toMatchObject({ code: 1, state: "deploying", app: "STARTED", release: "6.0.0" });
    expect(failed(stopped)).toEqual([]);
    expect(stopped?.output).toContain(
      `error: interrupted by SIGINT; the stop began, so the app may be stopped and update resume cannot continue the run; update abort --env prod --run ${stopped?.runId} starts the previous release and ends the run`,
    );
    expect(aborted).toMatchObject({ code: 1, state: "deploying" });
    expect(aborted?.output).toContain(
      `the abort could not start the previous release, so the app may be down: interrupted by SIGINT; update abort --env prod --run ${stopped?.runId} tries it again\n`,
    );
    expect(again).toMatchObject({ code: 0, state: "aborted", app: "STARTED", release: "6.0.0" });
  });

  it("leaves the deploy to update resume during the swap, the start, the verification and the retire", async () => {
    const [swap, start, verify, save, check, remove, last] = await inTerminal({
      commands: [
        { args: deploy, signal: { call: SWAP } },
        { args: resume, signal: { call: START, caught: true } },
        { args: resume, signal: { call: "created_ats", after: [START] } },
        { args: resume, signal: { call: "download-droplet" } },
        { args: resume, signal: { call: "droplets/current" } },
        { args: resume, signal: { call: "-X DELETE" } },
        { args: resume },
      ],
    });
    const goesOn = `update resume --env prod --run ${swap?.runId} continues the run, update abort --env prod --run ${swap?.runId} ends it\n`;
    expect(swap).toMatchObject({ code: 1, state: "down", app: "STOPPED", release: "6.0.0" });
    expect(swap?.output).toContain(
      `error: interrupted by SIGINT; the app is stopped, and a start by hand keeps the run from going on; ${goesOn}`,
    );
    expect(swap?.output).not.toContain("rolling back");
    expect(start).toMatchObject({ code: 1, state: "verifying", app: "STOPPED", release: "6.0.1" });
    expect(start?.output).toContain(
      `error: interrupted by SIGINT; the new release may be starting and is not verified; ${goesOn}`,
    );
    expect(verify).toMatchObject({ code: 1, state: "verifying", app: "STARTED", release: "6.0.1" });
    expect(verify?.output).toContain(
      `error: interrupted by SIGINT; the new release runs and is not verified; ${goesOn}`,
    );
    for (const result of [swap, start, verify]) expect(failed(result)).toEqual([]);
    for (const result of [save, remove]) {
      expect(result).toMatchObject({ code: 1, state: "verified" });
      expect(result?.output).toContain(
        `error: interrupted by SIGINT; the new release is verified, but retiring the previous releases failed: it was interrupted; their droplets can still be started by the platform on the converted data until update resume --env prod --run ${swap?.runId} has retired them\n`,
      );
    }
    expect(save?.output).not.toContain("it is deleted all the same");
    expect(check).toMatchObject({
      code: 1,
      state: "verified",
      records: ["run started", "resume started", "run-failed failed"],
    });
    expect(check?.output).toContain(
      `error: interrupted by SIGINT; update run ${swap?.runId} is verified; kestrel update resume --env prod --run ${swap?.runId} goes on from there\n`,
    );
    expect(last).toMatchObject({
      code: 0,
      state: "verified",
      app: "STARTED",
      release: "6.0.1",
      records: ["run started", "resume started", "retire started", "retire done", "run-done done"],
    });
  });

  it("leaves a rollback to update resume, also one that update resume runs", async () => {
    const [, check, stop, swap, before, start, verify, last] = await inTerminal({
      commands: [
        { args: deploy },
        { args: rollback, signal: { call: INSTANCES } },
        { args: rollback, signal: { call: STOP } },
        { args: rollback, signal: { call: SWAP } },
        { args: resume, signal: { call: INSTANCES } },
        { args: resume, signal: { call: START, carriedOut: true } },
        { args: resume, signal: { call: INSTANCES } },
        { args: resume },
      ],
    });
    for (const result of [check, stop])
      expect(result).toMatchObject({ code: 1, state: "verified", app: "STARTED", release: "6.0.1" });
    expect(check?.output).toContain("interrupted by SIGINT; nothing was stopped or changed\n");
    expect(stop?.output).toContain("the rollback stopped before it changed the store: interrupted by SIGINT\n");
    expect(swap).toMatchObject({ code: 1, state: "rolling-back", app: "STOPPED", release: "6.0.1" });
    expect(swap?.output).toContain(
      `the rollback did not finish: interrupted by SIGINT; update resume --env prod --run ${swap?.runId} runs it again`,
    );
    expect(before).toMatchObject({
      code: 1,
      state: "rolling-back",
      app: "STOPPED",
      release: "6.0.1",
      records: ["run started", "resume started", "run-failed failed"],
    });
    expect(before?.output).toContain(
      `error: interrupted by SIGINT; update run ${swap?.runId} is rolling-back; kestrel update resume --env prod --run ${swap?.runId} goes on from there\n`,
    );
    expect(start).toMatchObject({ code: 1, state: "rolling-back", app: "STARTED", release: "6.0.0" });
    expect(start?.output).toContain(
      `the rollback did not finish: interrupted by SIGINT; update resume --env prod --run ${swap?.runId} runs it again`,
    );
    expect(verify).toMatchObject({ code: 1, state: "rolling-back", app: "STARTED", release: "6.0.0" });
    expect(verify?.output).toContain(
      `since the rollback started it, but it could not be verified: interrupted by SIGINT; update resume --env prod --run ${swap?.runId} verifies it again`,
    );
    expect(last).toMatchObject({ code: 0, state: "rolled-back", app: "STARTED", release: "6.0.0" });
  });

  it("leaves the rollback of update abort to update resume", async () => {
    const [, aborted, resumed] = await inTerminal({
      commands: [{ args: deploy, signal: { call: SWAP } }, { args: abort, signal: { call: START } }, { args: resume }],
    });
    expect(aborted).toMatchObject({ code: 1, state: "rolling-back", app: "STOPPED", release: "6.0.0" });
    expect(aborted?.output).toContain(
      `the abort did not finish its rollback: interrupted by SIGINT; update resume --env prod --run ${aborted?.runId} runs it again`,
    );
    expect(resumed).toMatchObject({ code: 0, state: "rolled-back", app: "STARTED", release: "6.0.0" });
  });

  it("does not begin the automatic rollback after a verification that failed", async () => {
    const [held, last] = await inTerminal({
      release: { crashes: true },
      commands: [
        { args: deploy, signal: { call: INSTANCES, after: [START, "created_ats", INSTANCES] } },
        { args: resume },
      ],
    });
    expect(held).toMatchObject({ code: 1, state: "verifying", release: "6.0.1" });
    expect(held?.output).toContain(
      `; nothing was rolled back yet, and the new release was not stopped; update resume --env prod --run ${held?.runId} continues the run\n`,
    );
    expect(held?.records).not.toContain("rollback-guard started");
    expect(last).toMatchObject({ code: 3, state: "rolled-back", app: "STARTED", release: "6.0.0" });
  });
});
