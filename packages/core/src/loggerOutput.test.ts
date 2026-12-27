import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOST = `import { writeFileSync } from "node:fs";
import { consoleLogger } from ${JSON.stringify(new URL("logger.ts", import.meta.url).href)};
const caught = [];
process.on("uncaughtException", (error) => {
  caught.push(error.code);
  if (caught.length > 20) end();
  consoleLogger.error("uncaughtException", { error });
});
const end = () => {
  writeFileSync(process.argv[2], JSON.stringify(caught));
  process.exit(0);
};
process.stdin.once("end", () => {
  let lines = 0;
  const timer = setInterval(() => {
    lines += 1;
    consoleLogger.info("a line on stdout");
    if (process.argv[3] !== "own lines") {
      consoleLogger.warn("a line on stderr");
      consoleLogger.error("a line on stderr");
    }
    if (process.argv[3] === "own lines") console.error("a line of the host on stderr");
    if (lines < 5) return;
    clearInterval(timer);
    setTimeout(end, 20);
  }, 10);
}).resume();
`;

describe("consoleLogger in a host with handlers of its own", { timeout: 60_000 }, () => {
  async function caughtBy(output: "closed" | "full", lines: "all lines" | "own lines" = "all lines"): Promise<unknown> {
    const dir = tempDir("kestrel-logger-output-");
    dirs.push(dir);
    writeFileSync(join(dir, "host.mjs"), HOST);
    const full = output === "full" ? openSync("/dev/full", "w") : null;
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(dir, "host.mjs"), join(dir, "caught.json"), lines],
      { stdio: ["pipe", full ?? "pipe", full ?? "pipe"] },
    );
    const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
    if (full !== null) closeSync(full);
    await Promise.all(
      [child.stdout, child.stderr].map(
        (stream) =>
          new Promise<void>((resolve) => (stream === null ? resolve() : stream.once("close", resolve).destroy())),
      ),
    );
    child.stdin?.end();
    expect(await ended).toBe(0);
    return JSON.parse(readFileSync(join(dir, "caught.json"), "utf8"));
  }

  it("loses the lines of a closed pipe and raises no error, so a handler that logs what it catches has nothing to catch", async () => {
    expect(await caughtBy("closed")).toEqual([]);
  });

  it("covers the stream it has not written to yet, so a line of the host there raises no error either", async () => {
    expect(await caughtBy("closed", "own lines")).toEqual([]);
  });

  it.skipIf(!existsSync("/dev/full"))("loses the lines a full volume does not take and raises no error", async () => {
    expect(await caughtBy("full")).toEqual([]);
  });
});
