import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const HELPER = new URL("./directory.ts", import.meta.url).href;

function inRemovedDirectory(work: string): { signal: string | null; said: string } {
  const script = `
    import { rmdirSync } from "node:fs";
    import { createDirectory, createDirectorySync } from ${JSON.stringify(HELPER)};
    const gone = ${JSON.stringify(tempDir("kestrel-gone-"))};
    process.chdir(gone);
    rmdirSync(gone);
    try { ${work}; process.stdout.write("created"); } catch (refused) { process.stdout.write(refused.code + " " + refused.message); }
  `;
  const { signal, stdout } = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
    { timeout: 20_000, killSignal: "SIGKILL", encoding: "utf8" },
  );
  return { signal, said: stdout };
}

describe.skipIf(process.platform === "win32")(
  "a process whose working directory was removed",
  { timeout: 60_000 },
  () => {
    it.each(["createDirectorySync", "createDirectory"])(
      "is refused a relative path by %s, with the cause and the fix",
      (create) => {
        const { signal, said } = inRemovedDirectory(`await ${create}("data/files")`);
        expect(signal).toBeNull();
        expect(said).toBe(
          'ENOENT cannot create the directory "data/files": the working directory of this process no longer exists, so a relative path leads nowhere; restart the process in a directory that exists',
        );
      },
    );
  },
);
